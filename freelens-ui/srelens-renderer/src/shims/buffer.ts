// Browser shim for node:buffer; the "buffer" package provides Buffer.
export { Buffer, Blob, File, INSPECT_MAX_BYTES, SlowBuffer, isAscii, isUtf8, kMaxLength, kStringMaxLength, transcode } from "buffer";

import { Buffer } from "buffer";

const bufferModule = { Buffer };
export default bufferModule;
