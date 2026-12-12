use crate::types::CoreError;
use image::codecs::jpeg::JpegEncoder;
use image::{imageops, DynamicImage, ImageFormat, ImageReader, RgbImage, RgbaImage};
use serde::{Deserialize, Deserializer, Serialize};
use std::io::Cursor;

/// Pixel dimensions of an encoded or decoded image.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageDimensions {
    pub width: u32,
    pub height: u32,
}

/// Rectangular crop region in source pixel coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CropRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

fn default_true() -> bool {
    true
}

fn default_png_format() -> String {
    "png".to_string()
}

fn default_backdrop_mode() -> String {
    "transparent".to_string()
}

fn default_solid_color() -> [u8; 4] {
    [15, 23, 42, 255]
}

fn default_gradient_end_color() -> [u8; 4] {
    [56, 189, 248, 255]
}

fn default_feather_radius() -> u32 {
    1
}

fn deserialize_solid_color<'de, D>(deserializer: D) -> Result<[u8; 4], D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<[u8; 4]>::deserialize(deserializer)?;
    Ok(opt.unwrap_or_else(default_solid_color))
}

fn deserialize_gradient_end_color<'de, D>(deserializer: D) -> Result<[u8; 4], D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<[u8; 4]>::deserialize(deserializer)?;
    Ok(opt.unwrap_or_else(default_gradient_end_color))
}

/// Parameters for `process_image_bytes` / `process_image_wasm` (`ARCHITECTURE.md` Section 3.6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImageTransformParams {
    #[serde(default)]
    pub resize_width: Option<u32>,
    #[serde(default)]
    pub resize_height: Option<u32>,
    #[serde(default = "default_true")]
    pub preserve_aspect: bool,
    #[serde(default)]
    pub crop: Option<CropRect>,
    #[serde(default)]
    pub brightness: i32,
    #[serde(default)]
    pub contrast: f32,
    #[serde(default)]
    pub grayscale: bool,
    #[serde(default)]
    pub backdrop_color: Option<[u8; 4]>,
    #[serde(default = "default_png_format")]
    pub output_format: String,
}

impl Default for ImageTransformParams {
    fn default() -> Self {
        Self {
            resize_width: None,
            resize_height: None,
            preserve_aspect: true,
            crop: None,
            brightness: 0,
            contrast: 0.0,
            grayscale: false,
            backdrop_color: None,
            output_format: default_png_format(),
        }
    }
}

/// Options for AI alpha matte compositing (`ARCHITECTURE.md` Section 3.7).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AlphaComposeOptions {
    #[serde(default = "default_backdrop_mode")]
    pub backdrop_mode: String,
    #[serde(
        default = "default_solid_color",
        deserialize_with = "deserialize_solid_color"
    )]
    pub solid_color: [u8; 4],
    #[serde(
        default = "default_gradient_end_color",
        deserialize_with = "deserialize_gradient_end_color"
    )]
    pub gradient_end_color: [u8; 4],
    #[serde(default = "default_feather_radius")]
    pub feather_radius: u32,
    #[serde(default)]
    pub resize_width: Option<u32>,
    #[serde(default)]
    pub resize_height: Option<u32>,
    #[serde(default)]
    pub brightness: i32,
    #[serde(default)]
    pub contrast: f32,
    #[serde(default)]
    pub grayscale: bool,
    #[serde(default = "default_png_format")]
    pub output_format: String,
}

impl Default for AlphaComposeOptions {
    fn default() -> Self {
        Self {
            backdrop_mode: default_backdrop_mode(),
            solid_color: default_solid_color(),
            gradient_end_color: default_gradient_end_color(),
            feather_radius: default_feather_radius(),
            resize_width: None,
            resize_height: None,
            brightness: 0,
            contrast: 0.0,
            grayscale: false,
            output_format: default_png_format(),
        }
    }
}

/// Fast header-only inspection of encoded PNG/JPEG/WebP image dimensions.
pub fn inspect_image_dimensions(image_bytes: &[u8]) -> Result<ImageDimensions, CoreError> {
    if image_bytes.is_empty() {
        return Err(CoreError::ImageError("Empty image byte buffer".to_string()));
    }
    let reader = ImageReader::new(Cursor::new(image_bytes))
        .with_guessed_format()
        .map_err(|e| CoreError::ImageError(format!("Failed to detect image format: {}", e)))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| CoreError::ImageError(format!("Failed to read image dimensions: {}", e)))?;
    Ok(ImageDimensions { width, height })
}

/// Decodes PNG/JPEG/WebP bytes, executes crop, Lanczos3 resize, LUT brightness/contrast,
/// grayscale, optional solid backdrop compositing, and encodes to PNG, WebP, or JPEG.
pub fn process_image_bytes(
    image_bytes: &[u8],
    params: &ImageTransformParams,
) -> Result<Vec<u8>, CoreError> {
    if image_bytes.is_empty() {
        return Err(CoreError::ImageError("Empty image byte buffer".to_string()));
    }

    let decoded = image::load_from_memory(image_bytes)
        .map_err(|e| CoreError::ImageError(format!("Failed to decode image: {}", e)))?;
    let mut rgba = decoded.to_rgba8();

    // 1. Optional Crop
    if let Some(crop) = params.crop {
        let (img_w, img_h) = rgba.dimensions();
        if crop.x >= img_w || crop.y >= img_h || crop.width == 0 || crop.height == 0 {
            return Err(CoreError::ImageError(format!(
                "Invalid crop rect ({}, {}, {}x{}) for image {}x{}",
                crop.x, crop.y, crop.width, crop.height, img_w, img_h
            )));
        }
        let cw = crop.width.min(img_w - crop.x);
        let ch = crop.height.min(img_h - crop.y);
        rgba = imageops::crop_imm(&rgba, crop.x, crop.y, cw, ch).to_image();
    }

    // 2. Optional Lanczos3 Resize
    let (cur_w, cur_h) = rgba.dimensions();
    let (target_w, target_h) = compute_resize_dimensions(
        cur_w,
        cur_h,
        params.resize_width,
        params.resize_height,
        params.preserve_aspect,
    );
    if (target_w, target_h) != (cur_w, cur_h) {
        rgba = imageops::resize(&rgba, target_w, target_h, imageops::FilterType::Lanczos3);
    }

    // 3. Single-pass LUT Brightness, Contrast, Grayscale & Optional Backdrop
    let needs_lut = params.brightness != 0 || params.contrast.abs() > 1e-4;
    let lut = if needs_lut {
        Some(build_color_lut(params.brightness, params.contrast))
    } else {
        None
    };

    if lut.is_some() || params.grayscale || params.backdrop_color.is_some() {
        for px in rgba.as_mut().chunks_exact_mut(4) {
            let mut r = px[0];
            let mut g = px[1];
            let mut b = px[2];
            let mut a = px[3];

            if let Some(ref table) = lut {
                r = table[r as usize];
                g = table[g as usize];
                b = table[b as usize];
            }

            if params.grayscale {
                let lum = ((54u32 * r as u32 + 183u32 * g as u32 + 19u32 * b as u32) >> 8) as u8;
                r = lum;
                g = lum;
                b = lum;
            }

            if let Some(bg) = params.backdrop_color {
                let comp = alpha_over([r, g, b, a], bg);
                r = comp[0];
                g = comp[1];
                b = comp[2];
                a = comp[3];
            }

            px[0] = r;
            px[1] = g;
            px[2] = b;
            px[3] = a;
        }
    }

    encode_rgba_image(rgba, &params.output_format)
}

/// Composites a single-channel foreground alpha matte (`mask_width x mask_height`) onto an
/// encoded image with bilinear resampling, separable box-blur feathering, transparent/solid/gradient
/// studio backdrops, optional Lanczos3 resize, and PNG/WebP/JPEG encoding.
pub fn compose_alpha_mask(
    image_bytes: &[u8],
    mask_alpha: &[u8],
    mask_width: u32,
    mask_height: u32,
    opts: &AlphaComposeOptions,
) -> Result<Vec<u8>, CoreError> {
    if image_bytes.is_empty() {
        return Err(CoreError::ImageError("Empty image byte buffer".to_string()));
    }
    if mask_width == 0 || mask_height == 0 {
        return Err(CoreError::ImageError(
            "Alpha mask dimensions must be non-zero".to_string(),
        ));
    }
    let expected_len = (mask_width as usize).saturating_mul(mask_height as usize);
    if mask_alpha.len() != expected_len {
        return Err(CoreError::ImageError(format!(
            "Alpha mask byte length {} does not match {}x{} ({})",
            mask_alpha.len(),
            mask_width,
            mask_height,
            expected_len
        )));
    }

    let mode = opts.backdrop_mode.trim().to_ascii_lowercase();
    if !matches!(mode.as_str(), "transparent" | "solid" | "gradient") {
        return Err(CoreError::ImageError(format!(
            "Unsupported backdrop_mode '{}': expected transparent, solid, or gradient",
            opts.backdrop_mode
        )));
    }

    let decoded = image::load_from_memory(image_bytes)
        .map_err(|e| CoreError::ImageError(format!("Failed to decode image: {}", e)))?;
    let mut rgba = decoded.to_rgba8();
    let (img_w, img_h) = rgba.dimensions();

    // 1. Bilinearly resample alpha mask to match image dimensions if needed
    let mut alpha_plane = if (mask_width, mask_height) == (img_w, img_h) {
        mask_alpha.to_vec()
    } else {
        resample_alpha_bilinear(mask_alpha, mask_width, mask_height, img_w, img_h)
    };

    // 2. Separable 2-pass box-blur feathering (0..=6 px radius)
    let radius = opts.feather_radius.min(6);
    if radius > 0 {
        box_blur_alpha(&mut alpha_plane, img_w as usize, img_h as usize, radius as usize);
        box_blur_alpha(&mut alpha_plane, img_w as usize, img_h as usize, radius as usize);
    }

    // 3. Optional color grading + backdrop compositing
    let lut = if opts.brightness != 0 || opts.contrast.abs() > 1e-4 {
        Some(build_color_lut(opts.brightness, opts.contrast))
    } else {
        None
    };

    let inv_w = 1.0f32 / (img_w.max(1) as f32);
    let inv_h = 1.0f32 / (img_h.max(1) as f32);
    let raw_buf = rgba.as_mut();

    for y in 0..img_h {
        let row_offset = (y * img_w) as usize;
        let ny = (y as f32) * inv_h;
        for x in 0..img_w {
            let idx = row_offset + (x as usize);
            let px_offset = idx * 4;
            let mut r = raw_buf[px_offset];
            let mut g = raw_buf[px_offset + 1];
            let mut b = raw_buf[px_offset + 2];
            let orig_a = raw_buf[px_offset + 3];

            if let Some(ref table) = lut {
                r = table[r as usize];
                g = table[g as usize];
                b = table[b as usize];
            }
            if opts.grayscale {
                let lum = ((54u32 * r as u32 + 183u32 * g as u32 + 19u32 * b as u32) >> 8) as u8;
                r = lum;
                g = lum;
                b = lum;
            }

            let mask_a = alpha_plane[idx];
            let fg_a = ((orig_a as u32 * mask_a as u32 + 127) / 255) as u8;

            match mode.as_str() {
                "transparent" => {
                    if fg_a == 0 {
                        raw_buf[px_offset] = 0;
                        raw_buf[px_offset + 1] = 0;
                        raw_buf[px_offset + 2] = 0;
                        raw_buf[px_offset + 3] = 0;
                    } else {
                        raw_buf[px_offset] = r;
                        raw_buf[px_offset + 1] = g;
                        raw_buf[px_offset + 2] = b;
                        raw_buf[px_offset + 3] = fg_a;
                    }
                }
                "solid" => {
                    let out = alpha_over([r, g, b, fg_a], opts.solid_color);
                    raw_buf[px_offset..px_offset + 4].copy_from_slice(&out);
                }
                "gradient" => {
                    let nx = (x as f32) * inv_w;
                    let t = (0.35 * nx + 0.65 * ny).clamp(0.0, 1.0);
                    let bg = lerp_rgba(opts.solid_color, opts.gradient_end_color, t);
                    let out = alpha_over([r, g, b, fg_a], bg);
                    raw_buf[px_offset..px_offset + 4].copy_from_slice(&out);
                }
                _ => unreachable!(),
            }
        }
    }

    // 4. Optional Lanczos3 output resize
    if opts.resize_width.is_some() || opts.resize_height.is_some() {
        let preserve_aspect = opts.resize_width.is_none() || opts.resize_height.is_none();
        let (tw, th) = compute_resize_dimensions(
            img_w,
            img_h,
            opts.resize_width,
            opts.resize_height,
            preserve_aspect,
        );
        if (tw, th) != (img_w, img_h) {
            rgba = imageops::resize(&rgba, tw, th, imageops::FilterType::Lanczos3);
        }
    }

    encode_rgba_image(rgba, &opts.output_format)
}

/// Pure-Rust border-sampling foreground saliency alpha matte estimator for GPU-less Cloud Rust
/// workers (`alkyvo-server`) or offline fallback. Returns `(alpha_bytes, width, height)`.
pub fn estimate_foreground_alpha_mask(
    image_bytes: &[u8],
) -> Result<(Vec<u8>, u32, u32), CoreError> {
    if image_bytes.is_empty() {
        return Err(CoreError::ImageError("Empty image byte buffer".to_string()));
    }
    let decoded = image::load_from_memory(image_bytes)
        .map_err(|e| CoreError::ImageError(format!("Failed to decode image: {}", e)))?;
    let rgba = decoded.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 {
        return Err(CoreError::ImageError("Zero-sized image".to_string()));
    }

    let raw = rgba.as_raw();
    let border_x = ((w as usize) / 20).clamp(1, 24);
    let border_y = ((h as usize) / 20).clamp(1, 24);
    let step_x = ((w as usize) / 48).max(1);
    let step_y = ((h as usize) / 48).max(1);

    // Collect border pixel samples from all 4 edges
    let mut border_samples: Vec<[f32; 3]> = Vec::with_capacity(512);
    for y in (0..h as usize).step_by(step_y) {
        for x in (0..w as usize).step_by(step_x) {
            let on_border = y < border_y
                || y + border_y >= h as usize
                || x < border_x
                || x + border_x >= w as usize;
            if on_border {
                let idx = (y * (w as usize) + x) * 4;
                if raw[idx + 3] > 16 {
                    border_samples.push([
                        raw[idx] as f32,
                        raw[idx + 1] as f32,
                        raw[idx + 2] as f32,
                    ]);
                }
            }
        }
    }

    // If image already has native transparency, respect existing alpha channel
    if border_samples.is_empty() {
        let existing_alpha: Vec<u8> = raw.chunks_exact(4).map(|p| p[3]).collect();
        return Ok((existing_alpha, w, h));
    }

    // Select up to 12 diverse background color prototypes via greedy farthest-point sampling
    let mut prototypes: Vec<[f32; 3]> = Vec::with_capacity(12);
    // Start with the mean border color
    let mut mean = [0.0f32; 3];
    for s in &border_samples {
        mean[0] += s[0];
        mean[1] += s[1];
        mean[2] += s[2];
    }
    let inv_n = 1.0 / (border_samples.len() as f32);
    prototypes.push([mean[0] * inv_n, mean[1] * inv_n, mean[2] * inv_n]);

    for _ in 1..12 {
        let mut best_sample = None;
        let mut max_min_dist = 0.0f32;
        for s in &border_samples {
            let min_d = prototypes
                .iter()
                .map(|p| perceptual_dist_sq(*s, *p))
                .fold(f32::MAX, f32::min);
            if min_d > max_min_dist {
                max_min_dist = min_d;
                best_sample = Some(*s);
            }
        }
        // Only add prototype if it represents a distinct background shade
        if max_min_dist > 144.0 {
            if let Some(proto) = best_sample {
                prototypes.push(proto);
            }
        } else {
            break;
        }
    }

    // Compute adaptive background noise floor from border samples' distance to nearest prototype
    let mut border_dists: Vec<f32> = border_samples
        .iter()
        .map(|s| {
            prototypes
                .iter()
                .map(|p| perceptual_dist_sq(*s, *p))
                .fold(f32::MAX, f32::min)
                .sqrt()
        })
        .collect();
    border_dists.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let p90_noise = border_dists[(border_dists.len() * 9 / 10).min(border_dists.len() - 1)];

    let low_thresh = (p90_noise + 14.0).clamp(16.0, 48.0);
    let high_thresh = (low_thresh + 34.0).clamp(46.0, 96.0);
    let inv_span = 1.0 / (high_thresh - low_thresh);

    let mut mask = vec![0u8; (w as usize) * (h as usize)];
    let wf = w.max(1) as f32;
    let hf = h.max(1) as f32;

    for y in 0..h as usize {
        let ny = (y as f32 + 0.5) / hf;
        let edge_dist_y = ny.min(1.0 - ny);
        for x in 0..w as usize {
            let nx = (x as f32 + 0.5) / wf;
            let edge_dist_x = nx.min(1.0 - nx);
            let edge_margin = edge_dist_x.min(edge_dist_y); // 0.0 at border, 0.5 at center

            let px_idx = (y * (w as usize) + x) * 4;
            let orig_a = raw[px_idx + 3];
            if orig_a == 0 {
                mask[y * (w as usize) + x] = 0;
                continue;
            }

            let rgb = [
                raw[px_idx] as f32,
                raw[px_idx + 1] as f32,
                raw[px_idx + 2] as f32,
            ];
            let min_dist = prototypes
                .iter()
                .map(|p| perceptual_dist_sq(rgb, *p))
                .fold(f32::MAX, f32::min)
                .sqrt();

            // Subtle spatial prior: pixels right on the outermost 4% border need slightly
            // stronger contrast to be classified as foreground, while interior subject pixels get a mild boost
            let spatial_bias = if edge_margin < 0.04 {
                -6.0 * (1.0 - edge_margin / 0.04)
            } else if edge_margin > 0.18 {
                5.0
            } else {
                0.0
            };

            let score = ((min_dist + spatial_bias - low_thresh) * inv_span).clamp(0.0, 1.0);
            // Smoothstep curve for crisp subject interiors and clean edges
            let smooth = score * score * (3.0 - 2.0 * score);
            let combined = (smooth * (orig_a as f32 / 255.0) * 255.0).round() as u8;
            mask[y * (w as usize) + x] = combined;
        }
    }

    if w >= 4 && h >= 4 {
        box_blur_alpha(&mut mask, w as usize, h as usize, 1);
    }

    Ok((mask, w, h))
}

/// High-throughput raw RGBA buffer alpha compositor used directly by `run_wasm_benchmark`.
pub fn compose_rgba_buffer_in_place(rgba: &mut [u8], mask_alpha: &[u8], backdrop: [u8; 4]) {
    for (px, &m) in rgba.chunks_exact_mut(4).zip(mask_alpha.iter()) {
        let fg_a = ((px[3] as u32 * m as u32 + 127) / 255) as u8;
        let out = alpha_over([px[0], px[1], px[2], fg_a], backdrop);
        px.copy_from_slice(&out);
    }
}

#[inline]
fn perceptual_dist_sq(a: [f32; 3], b: [f32; 3]) -> f32 {
    let dr = a[0] - b[0];
    let dg = a[1] - b[1];
    let db = a[2] - b[2];
    0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db
}

fn compute_resize_dimensions(
    cur_w: u32,
    cur_h: u32,
    req_w: Option<u32>,
    req_h: Option<u32>,
    preserve_aspect: bool,
) -> (u32, u32) {
    let cur_w = cur_w.max(1);
    let cur_h = cur_h.max(1);
    match (req_w.filter(|&w| w > 0), req_h.filter(|&h| h > 0)) {
        (None, None) => (cur_w, cur_h),
        (Some(rw), None) => {
            if preserve_aspect {
                let th = ((cur_h as f64 * rw as f64) / cur_w as f64)
                    .round()
                    .max(1.0) as u32;
                (rw, th)
            } else {
                (rw, cur_h)
            }
        }
        (None, Some(rh)) => {
            if preserve_aspect {
                let tw = ((cur_w as f64 * rh as f64) / cur_h as f64)
                    .round()
                    .max(1.0) as u32;
                (tw, rh)
            } else {
                (cur_w, rh)
            }
        }
        (Some(rw), Some(rh)) => {
            if preserve_aspect {
                let scale = f64::min(rw as f64 / cur_w as f64, rh as f64 / cur_h as f64);
                let tw = (cur_w as f64 * scale).round().max(1.0) as u32;
                let th = (cur_h as f64 * scale).round().max(1.0) as u32;
                (tw, th)
            } else {
                (rw, rh)
            }
        }
    }
}

fn build_color_lut(brightness: i32, contrast: f32) -> [u8; 256] {
    let c = contrast.clamp(-250.0, 250.0);
    let factor = (259.0 * (c + 255.0)) / (255.0 * (259.0 - c));
    let b_offset = brightness.clamp(-255, 255) as f32;
    let mut lut = [0u8; 256];
    for (i, slot) in lut.iter_mut().enumerate() {
        let shifted = (i as f32) + b_offset;
        let adjusted = factor * (shifted - 128.0) + 128.0;
        *slot = adjusted.round().clamp(0.0, 255.0) as u8;
    }
    lut
}

#[inline]
fn alpha_over(fg: [u8; 4], bg: [u8; 4]) -> [u8; 4] {
    let fa = fg[3] as u32;
    if fa == 255 {
        return fg;
    }
    if fa == 0 {
        return bg;
    }
    let ba = bg[3] as u32;
    let inv_fa = 255 - fa;
    let out_a = fa + ((ba * inv_fa + 127) / 255);
    if out_a == 0 {
        return [0, 0, 0, 0];
    }
    let r = (fg[0] as u32 * fa + ((bg[0] as u32 * ba + 127) / 255) * inv_fa + out_a / 2) / out_a;
    let g = (fg[1] as u32 * fa + ((bg[1] as u32 * ba + 127) / 255) * inv_fa + out_a / 2) / out_a;
    let b = (fg[2] as u32 * fa + ((bg[2] as u32 * ba + 127) / 255) * inv_fa + out_a / 2) / out_a;
    [
        r.min(255) as u8,
        g.min(255) as u8,
        b.min(255) as u8,
        out_a.min(255) as u8,
    ]
}

#[inline]
fn lerp_rgba(c0: [u8; 4], c1: [u8; 4], t: f32) -> [u8; 4] {
    let inv = 1.0 - t;
    [
        (c0[0] as f32 * inv + c1[0] as f32 * t).round() as u8,
        (c0[1] as f32 * inv + c1[1] as f32 * t).round() as u8,
        (c0[2] as f32 * inv + c1[2] as f32 * t).round() as u8,
        (c0[3] as f32 * inv + c1[3] as f32 * t).round() as u8,
    ]
}

fn resample_alpha_bilinear(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
) -> Vec<u8> {
    let mut dst = vec![0u8; (dst_w as usize) * (dst_h as usize)];
    let scale_x = src_w as f32 / dst_w.max(1) as f32;
    let scale_y = src_h as f32 / dst_h.max(1) as f32;
    let max_sx = (src_w - 1) as f32;
    let max_sy = (src_h - 1) as f32;
    let sw = src_w as usize;

    for dy in 0..dst_h {
        let sy = ((dy as f32 + 0.5) * scale_y - 0.5).clamp(0.0, max_sy);
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(src_h as usize - 1);
        let wy = sy - y0 as f32;
        let inv_wy = 1.0 - wy;

        let dst_row = (dy * dst_w) as usize;
        for dx in 0..dst_w {
            let sx = ((dx as f32 + 0.5) * scale_x - 0.5).clamp(0.0, max_sx);
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(sw - 1);
            let wx = sx - x0 as f32;
            let inv_wx = 1.0 - wx;

            let p00 = src[y0 * sw + x0] as f32;
            let p10 = src[y0 * sw + x1] as f32;
            let p01 = src[y1 * sw + x0] as f32;
            let p11 = src[y1 * sw + x1] as f32;

            let top = p00 * inv_wx + p10 * wx;
            let bot = p01 * inv_wx + p11 * wx;
            dst[dst_row + dx as usize] = (top * inv_wy + bot * wy).round().clamp(0.0, 255.0) as u8;
        }
    }
    dst
}

fn box_blur_alpha(alpha: &mut [u8], width: usize, height: usize, radius: usize) {
    if radius == 0 || width <= 1 || height <= 1 {
        return;
    }
    let mut temp = vec![0u8; width * height];
    let kernel = (2 * radius + 1) as u32;

    // Horizontal sliding-window pass
    for y in 0..height {
        let row = y * width;
        let mut sum: u32 = (alpha[row] as u32) * (radius as u32);
        for rx in 0..=radius {
            let sx = rx.min(width - 1);
            sum += alpha[row + sx] as u32;
        }
        for x in 0..width {
            temp[row + x] = ((sum + kernel / 2) / kernel) as u8;
            let remove_x = x.saturating_sub(radius);
            let add_x = (x + radius + 1).min(width - 1);
            sum = sum + (alpha[row + add_x] as u32) - (alpha[row + remove_x] as u32);
        }
    }

    // Vertical sliding-window pass
    for x in 0..width {
        let mut sum: u32 = (temp[x] as u32) * (radius as u32);
        for ry in 0..=radius {
            let sy = ry.min(height - 1);
            sum += temp[sy * width + x] as u32;
        }
        for y in 0..height {
            alpha[y * width + x] = ((sum + kernel / 2) / kernel) as u8;
            let remove_y = y.saturating_sub(radius);
            let add_y = (y + radius + 1).min(height - 1);
            sum = sum + (temp[add_y * width + x] as u32) - (temp[remove_y * width + x] as u32);
        }
    }
}

fn encode_rgba_image(rgba: RgbaImage, format_str: &str) -> Result<Vec<u8>, CoreError> {
    let fmt = format_str
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    let mut out = Vec::new();
    match fmt.as_str() {
        "png" => {
            DynamicImage::ImageRgba8(rgba)
                .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
                .map_err(|e| CoreError::ImageError(format!("PNG encode error: {}", e)))?;
        }
        "webp" => {
            DynamicImage::ImageRgba8(rgba)
                .write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
                .map_err(|e| CoreError::ImageError(format!("WebP encode error: {}", e)))?;
        }
        "jpeg" | "jpg" => {
            let (w, h) = rgba.dimensions();
            let mut rgb = RgbImage::new(w, h);
            for (src, dst) in rgba.as_raw().chunks_exact(4).zip(rgb.as_mut().chunks_exact_mut(3)) {
                let comp = alpha_over([src[0], src[1], src[2], src[3]], [255, 255, 255, 255]);
                dst[0] = comp[0];
                dst[1] = comp[1];
                dst[2] = comp[2];
            }
            let mut encoder = JpegEncoder::new_with_quality(&mut out, 90);
            encoder
                .encode_image(&DynamicImage::ImageRgb8(rgb))
                .map_err(|e| CoreError::ImageError(format!("JPEG encode error: {}", e)))?;
        }
        other => {
            return Err(CoreError::ImageError(format!(
                "Unsupported output format '{}': expected png, webp, or jpeg",
                other
            )));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn generate_test_png(width: u32, height: u32) -> Vec<u8> {
        let mut img = RgbaImage::new(width, height);
        for y in 0..height {
            for x in 0..width {
                let in_center =
                    x >= width / 4 && x < (width * 3) / 4 && y >= height / 4 && y < (height * 3) / 4;
                if in_center {
                    img.put_pixel(x, y, Rgba([230, 60, 45, 255]));
                } else {
                    img.put_pixel(x, y, Rgba([20, 30, 45, 255]));
                }
            }
        }
        let mut bytes = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .unwrap();
        bytes
    }

    #[test]
    fn test_process_image_resize_crop_and_formats() {
        let src_png = generate_test_png(120, 80);
        let dims = inspect_image_dimensions(&src_png).unwrap();
        assert_eq!(
            dims,
            ImageDimensions {
                width: 120,
                height: 80
            }
        );

        // Resize preserving aspect ratio (120x80 -> 60x40) + WebP output
        let params = ImageTransformParams {
            resize_width: Some(60),
            resize_height: None,
            preserve_aspect: true,
            brightness: 10,
            contrast: 12.0,
            grayscale: false,
            output_format: "webp".to_string(),
            ..Default::default()
        };
        let webp_bytes = process_image_bytes(&src_png, &params).unwrap();
        assert_eq!(&webp_bytes[0..4], b"RIFF");
        assert_eq!(&webp_bytes[8..12], b"WEBP");
        let out_dims = inspect_image_dimensions(&webp_bytes).unwrap();
        assert_eq!(
            out_dims,
            ImageDimensions {
                width: 60,
                height: 40
            }
        );

        // Crop + Grayscale + JPEG output
        let jpeg_params = ImageTransformParams {
            crop: Some(CropRect {
                x: 10,
                y: 10,
                width: 50,
                height: 40,
            }),
            grayscale: true,
            output_format: "jpeg".to_string(),
            ..Default::default()
        };
        let jpeg_bytes = process_image_bytes(&src_png, &jpeg_params).unwrap();
        assert_eq!(&jpeg_bytes[0..2], &[0xFF, 0xD8]);
        let jpg_dims = inspect_image_dimensions(&jpeg_bytes).unwrap();
        assert_eq!(
            jpg_dims,
            ImageDimensions {
                width: 50,
                height: 40
            }
        );
    }

    #[test]
    fn test_compose_alpha_mask_transparent_solid_and_gradient() {
        let src_png = generate_test_png(64, 64);
        // Half-resolution 32x32 mask to exercise bilinear upsampling + feathering
        let mut mask = vec![0u8; 32 * 32];
        for y in 8..24 {
            for x in 8..24 {
                mask[y * 32 + x] = 255;
            }
        }

        // Transparent PNG cutout
        let opts_transparent = AlphaComposeOptions {
            backdrop_mode: "transparent".to_string(),
            feather_radius: 1,
            output_format: "png".to_string(),
            ..Default::default()
        };
        let out_png = compose_alpha_mask(&src_png, &mask, 32, 32, &opts_transparent).unwrap();
        let decoded = image::load_from_memory(&out_png).unwrap().to_rgba8();
        assert_eq!(decoded.get_pixel(0, 0)[3], 0); // corner transparent
        assert_eq!(decoded.get_pixel(32, 32)[3], 255); // center opaque

        // Gradient backdrop + WebP
        let opts_grad = AlphaComposeOptions {
            backdrop_mode: "gradient".to_string(),
            feather_radius: 2,
            resize_width: Some(48),
            output_format: "webp".to_string(),
            ..Default::default()
        };
        let out_grad = compose_alpha_mask(&src_png, &mask, 32, 32, &opts_grad).unwrap();
        let grad_img = image::load_from_memory(&out_grad).unwrap().to_rgba8();
        assert_eq!(grad_img.dimensions(), (48, 48));
        assert_eq!(grad_img.get_pixel(0, 0)[3], 255); // opaque backdrop
    }

    #[test]
    fn test_estimate_foreground_alpha_mask_on_synthetic_and_sample_subject() {
        let src_png = generate_test_png(80, 60);
        let (mask, w, h) = estimate_foreground_alpha_mask(&src_png).unwrap();
        assert_eq!((w, h), (80, 60));
        assert_eq!(mask.len(), 80 * 60);
        // Outer corner is background -> low alpha; center red square -> high alpha
        assert!(mask[0] < 32, "expected corner alpha < 32, got {}", mask[0]);
        let center_alpha = mask[30 * 80 + 40];
        assert!(
            center_alpha > 220,
            "expected center alpha > 220, got {}",
            center_alpha
        );

        let sample_subject = include_bytes!("../../../apps/web/public/samples/sample_subject.png");
        let (s_mask, sw, sh) = estimate_foreground_alpha_mask(sample_subject).unwrap();
        assert_eq!((sw, sh), (640, 480));
        assert_eq!(s_mask.len(), 640 * 480);
    }
}
