use std::io;

const MAX_CELLS: usize = 128 * 128;

fn quantize(value: f64) -> u8 {
    (value / 17.0).round().clamp(0.0, 15.0) as u8
}

fn color(r: f64, g: f64, b: f64) -> u8 {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    if max - min < 24.0 {
        0
    } else if max == r && g >= b {
        1
    } else if max == r {
        2
    } else if max == g && r >= b {
        3
    } else if max == g {
        4
    } else if r >= g {
        5
    } else {
        6
    }
}

fn channel_bounds(part: usize, pixels: usize, count: usize) -> (usize, usize, usize) {
    let start = (part * pixels / count).min(pixels - 1);
    let end = ((part + 1) * pixels / count).max(start + 1).min(pixels);
    (start, end, ((end - start) / 12).max(1))
}

fn luma(r: u8, g: u8, b: u8) -> f64 {
    0.2126 * f64::from(r) + 0.7152 * f64::from(g) + 0.0722 * f64::from(b)
}

pub(crate) fn sample_rgb(
    pixels: &[u8],
    width: usize,
    height: usize,
    columns: usize,
    rows: usize,
) -> io::Result<Vec<u8>> {
    let bytes = width.checked_mul(height).and_then(|n| n.checked_mul(3));
    if bytes != Some(pixels.len()) {
        return Err(io::Error::other(
            "Invalid RGB buffer length for screenshot feature grid",
        ));
    }
    sample_pixels(width, height, columns, rows, |x, y| {
        let at = (y * width + x) * 3;
        [pixels[at], pixels[at + 1], pixels[at + 2]]
    })
}

pub(crate) fn sample_pixels(
    width: usize,
    height: usize,
    columns: usize,
    rows: usize,
    pixel: impl Fn(usize, usize) -> [u8; 3],
) -> io::Result<Vec<u8>> {
    let cells = rows
        .checked_mul(columns)
        .filter(|&n| n != 0 && n <= MAX_CELLS);
    let Some(cells) = cells.filter(|_| width != 0 && height != 0) else {
        return Err(io::Error::other(
            "Invalid dimensions for screenshot feature grid",
        ));
    };
    let mut output = vec![0; cells * 3];
    let x_bounds: Vec<_> = (0..columns)
        .map(|x| channel_bounds(x, width, columns))
        .collect();
    let pixel_luma = |x, y| {
        let [r, g, b] = pixel(x, y);
        luma(r, g, b)
    };

    for gy in 0..rows {
        let (y0, y1, step_y) = channel_bounds(gy, height, rows);
        for (gx, &(x0, x1, step_x)) in x_bounds.iter().enumerate() {
            let mut luma_sum = 0.0;
            let mut edge_sum = 0.0;
            let mut red_sum = 0_u64;
            let mut green_sum = 0_u64;
            let mut blue_sum = 0_u64;
            let mut samples = 0_u32;
            for y in (y0..y1).step_by(step_y) {
                let down = (y + step_y).min(height - 1);
                for x in (x0..x1).step_by(step_x) {
                    let right = (x + step_x).min(width - 1);
                    let [r, g, b] = pixel(x, y);
                    let value = luma(r, g, b);
                    luma_sum += value;
                    red_sum += u64::from(r);
                    green_sum += u64::from(g);
                    blue_sum += u64::from(b);
                    edge_sum += ((value - pixel_luma(right, y)).abs()
                        + (value - pixel_luma(x, down)).abs())
                        / 2.0;
                    samples += 1;
                }
            }
            let divisor = f64::from(samples);
            let cell = gy * columns + gx;
            output[cell] = quantize(luma_sum / divisor);
            output[cells + cell] = quantize(edge_sum / divisor);
            output[2 * cells + cell] = color(
                red_sum as f64 / divisor,
                green_sum as f64 / divisor,
                blue_sum as f64 / divisor,
            );
        }
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_all_cells_on_one_pixel_when_the_grid_is_larger_than_the_image() {
        let output = sample_rgb(&[255, 0, 0], 1, 1, 2, 2).unwrap();
        assert_eq!(output, [3, 3, 3, 3, 0, 0, 0, 0, 1, 1, 1, 1]);
        assert!(sample_rgb(&[0], 1, 1, 2, 2).is_err());
    }
}
