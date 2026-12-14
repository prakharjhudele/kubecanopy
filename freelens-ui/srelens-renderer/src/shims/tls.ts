// Browser shim for node:tls. The renderer asks for CA certificates when a
// cluster connection is prepared; TLS itself is terminated by the srelens
// Rust backend, so the renderer never uses the list.

export function getCACertificates(_type: string): string[] {
  return [];
}

export const rootCertificates: string[] = [];

const tls = { getCACertificates, rootCertificates };
export default tls;
