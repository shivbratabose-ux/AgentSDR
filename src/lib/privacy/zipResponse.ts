/** A ZIP to download, never kept by the browser or anything in between. */
export function zipResponse(file: Uint8Array, name: string): Response {
  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="agentsdr-${name}-${new Date().toISOString().slice(0, 10)}.zip"`,
      "Cache-Control": "no-store",
    },
  });
}
