export const MAX_BULK_BYTES = 8_000_000;
export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_ARGUMENTS = 8192;
export const MAX_QUEUED_COMMANDS = 1024;
export const MAX_QUEUED_BYTES = 512 * 1024;

export function commandBytes(args: readonly Uint8Array[]) {
  let total = 8;
  for (const arg of args) total += arg.length + 8;
  return total;
}
