import type { HardwareDiagnostics } from '../types/alkyvo';
import { opfsIsAvailable } from './opfs';

interface GpuAdapterInfoLike {
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
  isFallbackAdapter?: boolean;
}

interface GpuAdapterLimitsLike {
  maxBufferSize?: number;
  maxStorageBufferBindingSize?: number;
}

interface GpuAdapterLike {
  info?: GpuAdapterInfoLike;
  limits?: GpuAdapterLimitsLike;
  isFallbackAdapter?: boolean;
  requestAdapterInfo?: () => Promise<GpuAdapterInfoLike>;
}

interface NavigatorGpuLike {
  requestAdapter?: (options?: {
    powerPreference?: 'high-performance' | 'low-power';
  }) => Promise<GpuAdapterLike | null>;
}

interface NavigatorConnectionLike {
  downlink?: number;
  effectiveType?: string;
}

// Verified minimal WebAssembly SIMD128 module: () -> v128 { i32.const 0; i8x16.splat }
const WASM_SIMD128_PROBE_MODULE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d,
  0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b,
]);

export function validateWasmSimd128(): boolean {
  try {
    return (
      typeof WebAssembly !== 'undefined' &&
      typeof WebAssembly.validate === 'function' &&
      WebAssembly.validate(WASM_SIMD128_PROBE_MODULE)
    );
  } catch {
    return false;
  }
}

async function requestGpuAdapterSafely(gpu: NavigatorGpuLike): Promise<GpuAdapterLike | null> {
  if (typeof gpu.requestAdapter !== 'function') {
    return null;
  }

  const requestWithGuard = async (
    opts?: { powerPreference?: 'high-performance' | 'low-power' },
  ): Promise<GpuAdapterLike | null> => {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timerId = setTimeout(() => resolve(null), 2500);
      });
      const adapter = await Promise.race([gpu.requestAdapter!(opts), timeoutPromise]);
      return adapter ?? null;
    } catch {
      return null;
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    }
  };

  const highPerf = await requestWithGuard({ powerPreference: 'high-performance' });
  if (highPerf) {
    return highPerf;
  }
  return requestWithGuard();
}

export async function probeClientHardware(fileSizeBytes = 0): Promise<HardwareDiagnostics> {
  const hasNavigator = typeof navigator !== 'undefined';
  const userAgent = hasNavigator && navigator.userAgent ? navigator.userAgent : 'unknown';

  const navAny = hasNavigator
    ? (navigator as unknown as {
        gpu?: NavigatorGpuLike;
        connection?: NavigatorConnectionLike;
        mozConnection?: NavigatorConnectionLike;
        webkitConnection?: NavigatorConnectionLike;
        userAgentData?: { mobile?: boolean };
      })
    : {};

  const isMobile =
    Boolean(navAny.userAgentData?.mobile) ||
    /Android|iPhone|iPad|iPod|Mobile|Opera Mini|IEMobile/i.test(userAgent);

  const hardwareConcurrency =
    hasNavigator && typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency > 0
      ? navigator.hardwareConcurrency
      : 4;

  const crossOriginIsolatedFlag =
    typeof globalThis !== 'undefined' && 'crossOriginIsolated' in globalThis
      ? Boolean((globalThis as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated)
      : false;

  const wasmSimdSupported = validateWasmSimd128();

  const opfsDirectSupport =
    hasNavigator && typeof navigator.storage?.getDirectory === 'function';
  const opfsVerified = opfsDirectSupport ? await opfsIsAvailable() : false;

  const conn = navAny.connection ?? navAny.mozConnection ?? navAny.webkitConnection;
  let networkBandwidthMbps = isMobile ? 25.0 : 120.0;
  if (conn && typeof conn.downlink === 'number' && Number.isFinite(conn.downlink) && conn.downlink > 0) {
    networkBandwidthMbps = Math.round(conn.downlink * 10) / 10;
  }

  let storageQuotaMb = 0;
  let storageUsageMb = 0;
  if (hasNavigator && typeof navigator.storage?.estimate === 'function') {
    try {
      const estimate = await navigator.storage.estimate();
      storageQuotaMb = Math.round(((estimate.quota ?? 0) / (1024 * 1024)) * 10) / 10;
      storageUsageMb = Math.round(((estimate.usage ?? 0) / (1024 * 1024)) * 100) / 100;
    } catch {
      storageQuotaMb = 0;
      storageUsageMb = 0;
    }
  }

  let hasWebgpu = false;
  let vramEstimateMb = 0;
  let maxBufferSizeMb = 0;
  let gpuVendor = 'Unavailable';
  let gpuArchitecture = 'wasm-simd128-cpu';
  let gpuDescription = 'WebGPU unavailable — running on Rust WebAssembly SIMD128';

  if (navAny.gpu) {
    const adapter = await requestGpuAdapterSafely(navAny.gpu);
    if (adapter) {
      hasWebgpu = true;

      let info: GpuAdapterInfoLike | undefined = adapter.info;
      if (!info && typeof adapter.requestAdapterInfo === 'function') {
        try {
          info = await adapter.requestAdapterInfo();
        } catch {
          info = undefined;
        }
      }

      const maxBufferBytes = Number(adapter.limits?.maxBufferSize ?? 268_435_456);
      const maxStorageBindingBytes = Number(
        adapter.limits?.maxStorageBufferBindingSize ?? 134_217_728,
      );

      maxBufferSizeMb = Math.max(1, Math.round(maxBufferBytes / (1024 * 1024)));
      const peakLimitBytes = Math.max(maxBufferBytes, maxStorageBindingBytes);
      // WebGPU implementations typically cap single-buffer allocations at ~25% of total device VRAM
      const heuristicVramMb = Math.round((peakLimitBytes * 4) / (1024 * 1024));
      const isFallback = Boolean(adapter.isFallbackAdapter || info?.isFallbackAdapter);

      if (isFallback) {
        vramEstimateMb = Math.min(1024, Math.max(512, maxBufferSizeMb));
      } else if (isMobile) {
        vramEstimateMb = Math.min(8192, Math.max(1536, heuristicVramMb));
      } else {
        vramEstimateMb = Math.min(24576, Math.max(2048, heuristicVramMb));
      }

      gpuVendor = info?.vendor && info.vendor.trim().length > 0 ? info.vendor.trim() : 'WebGPU GPU';
      gpuArchitecture =
        info?.architecture && info.architecture.trim().length > 0
          ? info.architecture.trim()
          : isFallback
            ? 'software-adapter'
            : 'hardware-gpu';
      gpuDescription =
        info?.description && info.description.trim().length > 0
          ? info.description.trim()
          : info?.device && info.device.trim().length > 0
            ? info.device.trim()
            : `${gpuVendor} (${gpuArchitecture})`;
    }
  }

  return {
    has_webgpu: hasWebgpu,
    vram_estimate_mb: vramEstimateMb,
    hardware_concurrency: hardwareConcurrency,
    is_mobile: isMobile,
    network_bandwidth_mbps: networkBandwidthMbps,
    file_size_bytes: Math.max(0, Math.floor(fileSizeBytes)),
    cross_origin_isolated: crossOriginIsolatedFlag,
    wasm_simd_supported: wasmSimdSupported,
    gpu_vendor: gpuVendor,
    gpu_architecture: gpuArchitecture,
    gpu_description: gpuDescription,
    max_buffer_size_mb: maxBufferSizeMb,
    opfs_available: opfsVerified,
    storage_quota_mb: storageQuotaMb,
    storage_usage_mb: storageUsageMb,
    user_agent: userAgent,
  };
}
