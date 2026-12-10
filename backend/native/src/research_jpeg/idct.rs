// The fixed-point rounding is adapted from jpeg-js (Copyright 2011
// notmasteryet), licensed under Apache-2.0. See LICENSE-APACHE at the repo root.
// The original JavaScript conversion to signed 32 bits happens before shifts.

const COS_1: i32 = 4017;
const SIN_1: i32 = 799;
const COS_3: i32 = 3406;
const SIN_3: i32 = 2276;
const COS_6: i32 = 1567;
const SIN_6: i32 = 3784;
const SQRT_2: i32 = 5793;
const HALF_SQRT_2: i32 = 2896;

#[inline]
fn multiply(a: i32, b: i32, rounding: i32, shift: u32) -> i32 {
    a.wrapping_mul(b).wrapping_add(rounding) >> shift
}

#[inline]
fn rotate(a: i32, b: i32, sin: i32, cos: i32, rounding: i32, shift: u32) -> (i32, i32) {
    let cos_sum = a.wrapping_mul(cos).wrapping_sub(b.wrapping_mul(sin));
    let sin_sum = a.wrapping_mul(sin).wrapping_add(b.wrapping_mul(cos));
    (
        cos_sum.wrapping_add(rounding) >> shift,
        sin_sum.wrapping_add(rounding) >> shift,
    )
}

#[inline]
fn butterfly(a: i32, b: i32) -> (i32, i32) {
    ((a + b + 1) >> 1, (a - b + 1) >> 1)
}

#[inline]
fn transform<const ROW: bool>(p: [i32; 8]) -> [i32; 8] {
    if p[1..].iter().all(|&x| x == 0) {
        let dc = if ROW {
            multiply(SQRT_2, p[0], 512, 10)
        } else {
            multiply(SQRT_2, p[0], 8192, 14)
        };
        return [dc; 8];
    }
    let (rounding, shift, odd_shift) = if ROW { (128, 8, 4) } else { (2048, 12, 0) };
    let v0 = multiply(SQRT_2, p[0], rounding, shift);
    let v1 = multiply(SQRT_2, p[4], rounding, shift);
    let v4 = multiply(HALF_SQRT_2, p[1] - p[7], rounding, shift);
    let v7 = multiply(HALF_SQRT_2, p[1] + p[7], rounding, shift);
    let (v0, v1) = butterfly(v0, v1);
    let (v2, v3) = rotate(p[2], p[6], SIN_6, COS_6, rounding, shift);
    let (v4, v6) = butterfly(v4, p[5] << odd_shift);
    let (v7, v5) = butterfly(v7, p[3] << odd_shift);
    let (v0, v3) = butterfly(v0, v3);
    let (v1, v2) = butterfly(v1, v2);
    let (v4, v7) = rotate(v4, v7, SIN_3, COS_3, 2048, 12);
    let (v5, v6) = rotate(v5, v6, SIN_1, COS_1, 2048, 12);
    [
        v0 + v7,
        v1 + v6,
        v2 + v5,
        v3 + v4,
        v3 - v4,
        v2 - v5,
        v1 - v6,
        v0 - v7,
    ]
}

#[inline]
fn to_sample(value: i32) -> u8 {
    (128 + ((value + 8) >> 4)).clamp(0, 255) as u8
}

pub(super) fn inverse(mut coefficients: [i32; 64]) -> [u8; 64] {
    if coefficients[1..].iter().all(|&x| x == 0) {
        let row = multiply(SQRT_2, coefficients[0], 512, 10);
        return [to_sample(multiply(SQRT_2, row, 8192, 14)); 64];
    }
    for row in coefficients.as_chunks_mut::<8>().0 {
        *row = transform::<true>(*row);
    }
    let mut output = [0; 64];
    for column in 0..8 {
        let p = std::array::from_fn(|row| coefficients[row * 8 + column]);
        for (row, v) in transform::<false>(p).into_iter().enumerate() {
            output[row * 8 + column] = to_sample(v);
        }
    }
    output
}
