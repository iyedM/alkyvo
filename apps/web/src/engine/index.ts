export { probeClientHardware, validateWasmSimd128 } from './hardware';

export {
  opfsIsAvailable,
  opfsWriteFile,
  opfsReadFile,
  opfsListFiles,
  opfsDeleteFile,
  opfsClearAll,
} from './opfs';

export {
  ensureWasmLoaded,
  getWasmModule,
  planWorkflowDag,
  hashBytesBlake3,
  computeCacheKeyWasm,
  runNativeWasmBenchmark,
  type AlkyvoWasmExports,
  type WasmExports,
  type WasmStreamingHasherInstance,
  type WasmStreamingHasherConstructor,
} from './wasmClient';

export {
  extractPdfTextAndPreview,
  extractImageTextViaOcr,
  type PdfExtractionResult,
  type ImageOcrExtractionResult,
} from './pdfOcr';

export {
  runAudioPipeline,
  runImagePipeline,
  recomposeImageBackdrop,
  runDocumentPipeline,
  executeWorkflowDag,
  terminateMediaWorkerPool,
  type AudioPipelineOptions,
  type ExtendedImagePipelineOptions,
  type RecomposeImageParams,
  type DocumentPipelineOptions,
  type DagNodeExecutionReport,
  type WorkflowExecutionResult,
  type ExecuteWorkflowOptions,
} from './pipelineController';

export {
  apiGetHealth,
  apiGetStats,
  apiReportLocalTelemetry,
  apiUploadFile,
  apiListFiles,
  apiDownloadFileBytes,
  apiPlanDagCloud,
  apiSubmitCloudJob,
  apiWaitForCloudJob,
  apiListJobs,
  apiGetJob,
  apiListWorkflows,
  apiSaveWorkflow,
  apiDeleteWorkflow,
  connectTelemetrySocket,
  type ServerHealthResponse,
  type LocalTelemetryPayload,
  type SubmitCloudJobParams,
  type WsConnectionState,
} from './apiClient';
