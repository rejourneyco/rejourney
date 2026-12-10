//! Baseline JPEG decoding for research screenshots. Unsupported modes use the
//! application's compatibility decoder.

mod idct;

const MAX_PIXELS: usize = 8_000_000;
const ZIGZAG: [usize; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
    13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
    52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

struct Huffman {
    short: [u16; 256],
    ends: [u32; 16],
    offsets: [i32; 16],
    values: Vec<u8>,
}

impl Huffman {
    fn new(counts: &[u8], values: &[u8]) -> Option<Self> {
        if values.is_empty() || values.len() > 256 {
            return None;
        }
        let mut table = Self {
            short: [0; 256],
            ends: [0; 16],
            offsets: [0; 16],
            values: values.to_vec(),
        };
        let mut code = 0;
        let mut index = 0;
        for (length, &count) in counts.iter().enumerate() {
            let count = u32::from(count);
            let end = code + count;
            if end >= 2 << length {
                return None;
            }
            table.ends[length] = end;
            table.offsets[length] = index as i32 - code as i32;
            if length < 8 {
                let shift = 7 - length;
                for code in code..end {
                    let start = (code << shift) as usize;
                    let value = u16::from(values[index]);
                    table.short[start..start + (1 << shift)]
                        .fill(((length as u16 + 1) << 8) | value);
                    index += 1;
                }
            } else {
                index += count as usize;
            }
            code = end << 1;
        }
        Some(table)
    }

    fn read(&self, bits: &mut Entropy<'_>) -> Option<u8> {
        if bits.fill(8) {
            let entry = self.short[bits.peek(8) as usize];
            if entry != 0 {
                bits.available -= (entry >> 8) as u8;
                return Some(entry as u8);
            }
        }
        let mut code = 0;
        for (length, &end) in self.ends.iter().enumerate() {
            code = (code << 1) | bits.read(1)?;
            if code < end {
                return self
                    .values
                    .get((code as i32 + self.offsets[length]) as usize)
                    .copied();
            }
        }
        None
    }
}

struct Entropy<'a> {
    data: &'a [u8],
    window: u32,
    available: u8,
}

impl Entropy<'_> {
    fn fill(&mut self, count: u8) -> bool {
        while self.available < count {
            let Some(&byte) = self.data.first() else {
                return false;
            };
            let consumed = if byte == 0xff {
                if self.data.get(1) != Some(&0) {
                    return false;
                }
                2
            } else {
                1
            };
            self.data = &self.data[consumed..];
            self.window = (self.window << 8) | u32::from(byte);
            self.available += 8;
        }
        true
    }

    fn peek(&self, count: u8) -> u32 {
        (self.window >> (self.available - count)) & ((1 << count) - 1)
    }

    fn read(&mut self, count: u8) -> Option<u32> {
        if !self.fill(count) {
            return None;
        }
        let value = self.peek(count);
        self.available -= count;
        Some(value)
    }

    fn signed(&mut self, count: u8) -> Option<i32> {
        if count == 0 {
            return Some(0);
        }
        let value = self.read(count)? as i32;
        Some(if value < 1 << (count - 1) {
            value + 1 - (1 << count)
        } else {
            value
        })
    }

    fn expect_marker(&mut self, expected: u8) -> Option<()> {
        if self.available > 7 {
            return None;
        }
        self.available = 0;
        (read_marker(&mut self.data)? == expected).then_some(())
    }
}

fn read_marker(data: &mut &[u8]) -> Option<u8> {
    let (&0xff, mut remaining) = data.split_first()? else {
        return None;
    };
    while let Some((&0xff, rest)) = remaining.split_first() {
        remaining = rest;
    }
    let (&marker, rest) = remaining.split_first()?;
    *data = rest;
    Some(marker)
}

fn read_word(bytes: &[u8]) -> Option<usize> {
    let bytes = bytes.first_chunk::<2>()?;
    Some(usize::from(u16::from_be_bytes(*bytes)))
}

#[derive(Clone, Copy)]
struct Channel {
    id: u8,
    horizontal: usize,
    vertical: usize,
    quant: usize,
}

#[derive(Default)]
struct Plane {
    samples: Vec<u8>,
    stride: usize,
}

pub(super) struct Image {
    planes: [Plane; 3],
    horizontal: usize,
    vertical: usize,
}

impl Image {
    pub(super) fn rgb(&self, x: usize, y: usize) -> [u8; 3] {
        let luma = &self.planes[0];
        let y_sample = luma.samples[y * luma.stride + x];
        let cb = &self.planes[1];
        if cb.samples.is_empty() {
            return [y_sample; 3];
        }
        let position = (y / self.vertical) * cb.stride + x / self.horizontal;
        let y_sample = f64::from(y_sample);
        let cb_sample = f64::from(cb.samples[position]) - 128.0;
        let cr_sample = f64::from(self.planes[2].samples[position]) - 128.0;
        // Float-to-byte conversion saturates and truncates, as in jpeg-js.
        [
            (y_sample + 1.402 * cr_sample) as u8,
            (y_sample - 0.3441363 * cb_sample - 0.71413636 * cr_sample) as u8,
            (y_sample + 1.772 * cb_sample) as u8,
        ]
    }
}

#[derive(Default)]
struct Header {
    channels: Vec<Channel>,
    quant: [Option<[i32; 64]>; 4],
    dc: [Option<Huffman>; 4],
    ac: [Option<Huffman>; 4],
    restart: usize,
}

impl Header {
    fn frame(&mut self, segment: &[u8], width: usize, height: usize) -> Option<()> {
        let &[8, _, _, _, _, components @ (1 | 3), ref channels @ ..] = segment else {
            return None;
        };
        if !self.channels.is_empty()
            || channels.len() != usize::from(components) * 3
            || read_word(&segment[1..])? != height
            || read_word(&segment[3..])? != width
        {
            return None;
        }
        for (index, channel) in channels.chunks_exact(3).enumerate() {
            let [id, sampling, quant, ..] = *channel else {
                return None;
            };
            let (h, v) = (usize::from(sampling >> 4), usize::from(sampling & 15));
            if (components == 3 && usize::from(id) != index + 1)
                || quant > 3
                || !matches!((h, v), (1, 1) | (1, 2) | (2, 1) | (2, 2))
                || ((index > 0 || components == 1) && sampling != 0x11)
            {
                return None;
            }
            self.channels.push(Channel {
                id,
                horizontal: h,
                vertical: v,
                quant: usize::from(quant),
            });
        }
        Some(())
    }

    fn quantization(&mut self, mut segment: &[u8]) -> Option<()> {
        while !segment.is_empty() {
            let (table, rest) = segment.split_at_checked(65)?;
            let slot = self.quant.get_mut(usize::from(table[0]))?;
            let mut quant = [0; 64];
            for (&index, &value) in ZIGZAG.iter().zip(&table[1..]) {
                if value == 0 {
                    return None;
                }
                quant[index] = i32::from(value);
            }
            *slot = Some(quant);
            segment = rest;
        }
        Some(())
    }

    fn huffman(&mut self, mut segment: &[u8]) -> Option<()> {
        while !segment.is_empty() {
            let (header, rest) = segment.split_at_checked(17)?;
            let counts = &header[1..];
            let count = counts.iter().map(|&n| usize::from(n)).sum();
            let (values, rest) = rest.split_at_checked(count)?;
            let tables = match header[0] >> 4 {
                0 => &mut self.dc,
                1 => &mut self.ac,
                _ => return None,
            };
            *tables.get_mut(usize::from(header[0] & 15))? = Some(Huffman::new(counts, values)?);
            segment = rest;
        }
        Some(())
    }

    fn scan(&self, segment: &[u8], data: &[u8], width: usize, height: usize) -> Option<Image> {
        let (&count, selectors) = segment.split_first()?;
        let (selectors, suffix) = selectors.split_at_checked(2 * usize::from(count))?;
        if usize::from(count) != self.channels.len() || suffix != [0, 63, 0] {
            return None;
        }
        let mut scan = Vec::with_capacity(self.channels.len());
        for (selector, channel) in selectors.chunks_exact(2).zip(&self.channels) {
            if selector[0] != channel.id {
                return None;
            }
            let dc = self.dc.get(usize::from(selector[1] >> 4))?.as_ref()?;
            let ac = self.ac.get(usize::from(selector[1] & 15))?.as_ref()?;
            let quant = self.quant[channel.quant].as_ref()?;
            scan.push(ScanChannel {
                dc,
                ac,
                quant,
                predictor: 0,
            });
        }
        let luma = self.channels.first()?;
        let rows = height.div_ceil(luma.vertical * 8);
        let columns = width.div_ceil(luma.horizontal * 8);
        let mut image = Image {
            planes: Default::default(),
            horizontal: luma.horizontal,
            vertical: luma.vertical,
        };
        for (plane, channel) in image.planes.iter_mut().zip(&self.channels) {
            plane.stride = columns * channel.horizontal * 8;
            plane.samples = vec![0; plane.stride * rows * channel.vertical * 8];
        }
        let mut bits = Entropy {
            data,
            window: 0,
            available: 0,
        };
        let mut next_restart = 0;
        let mut remaining = self.restart;
        for row in 0..rows {
            for column in 0..columns {
                if self.restart != 0 {
                    if remaining == 0 {
                        bits.expect_marker(0xd0 + next_restart)?;
                        for component in &mut scan {
                            component.predictor = 0;
                        }
                        next_restart = (next_restart + 1) % 8;
                        remaining = self.restart;
                    }
                    remaining -= 1;
                }
                for ((plane, channel), table) in
                    image.planes.iter_mut().zip(&self.channels).zip(&mut scan)
                {
                    for y in 0..channel.vertical {
                        for x in 0..channel.horizontal {
                            let block = table.read_block(&mut bits)?;
                            let top = (row * channel.vertical + y) * 8;
                            let left = (column * channel.horizontal + x) * 8;
                            for (dy, pixels) in block.chunks_exact(8).enumerate() {
                                let at = (top + dy) * plane.stride + left;
                                plane.samples[at..at + 8].copy_from_slice(pixels);
                            }
                        }
                    }
                }
            }
        }
        bits.expect_marker(0xd9)?;
        Some(image)
    }
}

struct ScanChannel<'a> {
    dc: &'a Huffman,
    ac: &'a Huffman,
    quant: &'a [i32; 64],
    predictor: i32,
}

impl ScanChannel<'_> {
    fn read_block(&mut self, bits: &mut Entropy<'_>) -> Option<[u8; 64]> {
        let mut coefficients = [0; 64];
        let category = self.dc.read(bits)?;
        if category > 11 {
            return None;
        }
        self.predictor += bits.signed(category)?;
        if !(-2048..=2047).contains(&self.predictor) {
            return None;
        }
        coefficients[0] = self.predictor * self.quant[0];
        let mut cursor = 1;
        while cursor < 64 {
            let symbol = self.ac.read(bits)?;
            match symbol {
                0 => break,
                0xf0 => {
                    cursor += 16;
                    if cursor > 64 {
                        return None;
                    }
                }
                _ => {
                    let category = symbol & 15;
                    if !(1..=10).contains(&category) {
                        return None;
                    }
                    cursor += usize::from(symbol >> 4);
                    let index = *ZIGZAG.get(cursor)?;
                    coefficients[index] = bits.signed(category)? * self.quant[index];
                    cursor += 1;
                }
            }
        }
        Some(idct::inverse(coefficients))
    }
}

pub(super) fn decode(mut data: &[u8], width: usize, height: usize) -> Option<Image> {
    if width
        .checked_mul(height)
        .filter(|pixels| (1..=MAX_PIXELS).contains(pixels))
        .is_none()
        || read_marker(&mut data)? != 0xd8
    {
        return None;
    }
    let mut header = Header::default();
    loop {
        let marker = read_marker(&mut data)?;
        let length = read_word(data)?.checked_sub(2)?;
        let (segment, rest) = data.get(2..)?.split_at_checked(length)?;
        data = rest;
        match marker {
            0xc0 => header.frame(segment, width, height)?,
            0xc4 => header.huffman(segment)?,
            0xdb => header.quantization(segment)?,
            0xdd if segment.len() == 2 => header.restart = read_word(segment)?,
            0xda => return header.scan(segment, data, width, height),
            0xe0..=0xef | 0xfe => {}
            _ => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A synthetic 33×49 image with 4:2:0 chroma and a restart marker per MCU.
    const JPEG: &[u8] = include_bytes!("../tests/fixtures/research-420-restarts.jpg");

    #[test]
    fn matches_the_compatibility_decoders_rgb_bytes() {
        let image = decode(JPEG, 33, 49).unwrap();
        let mut hash = 0xcbf29ce484222325_u64;
        for y in 0..49 {
            for x in 0..33 {
                for byte in image.rgb(x, y) {
                    hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
                }
            }
        }
        assert_eq!(hash, 0x67d49e0f1c6223e6);
    }

    #[test]
    fn defers_dimensions_mismatch_and_truncated_input() {
        assert!(decode(JPEG, 32, 49).is_none());
        for end in 0..JPEG.len() {
            assert!(decode(&JPEG[..end], 33, 49).is_none(), "cut at {end}");
        }
    }
}
