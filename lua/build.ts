import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sdk = process.env.WASI_SDK_PATH;
if (!sdk) throw new Error("Set WASI_SDK_PATH to the unpacked wasi-sdk-35.0 directory");
const temp = await mkdtemp(join(tmpdir(), "radish-lua-"));
const source = "https://www.lua.org/ftp/lua-5.1.5.tar.gz";
const sha = "2640fc56a795f29d28ef15e13c34a47e223960b0240e8cb0a82d9b0738695333";
try {
  const archive = await (await fetch(source)).arrayBuffer();
  if (Bun.SHA256.hash(archive, "hex") !== sha) throw new Error("Unexpected Lua source digest");
  await $`tar -xzf - -C ${temp} < ${archive}`;
  const dir = join(temp, "lua-5.1.5/src");
  const sources = [
    "lapi", "lcode", "ldebug", "ldo", "ldump", "lfunc", "lgc", "llex", "lmem", "lobject",
    "lopcodes", "lparser", "lstate", "lstring", "ltable", "ltm", "lundump", "lvm", "lzio",
    "lauxlib", "lmathlib",
  ].map(name => join(dir, name + ".c"));
  const exports = [
    "gettop", "settop", "checkstack", "type", "tonumber", "toboolean", "objlen", "pushnumber",
    "pushboolean", "pushlstring", "createtable", "rawseti", "rawgeti", "pcall",
  ].map(name => "-Wl,--export=lua_" + name);
  const output = join(temp, "lua.wasm");
  await $`${sdk}/bin/clang --target=wasm32-wasip1 -Os -ffunction-sections -fdata-sections -nostartfiles -I${dir}\
    -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false -lsetjmp\
    -Wl,--wrap=__wasi_poll_oneoff,--export=__wasm_call_ctors,--wrap=exit,--wrap=abort,--no-entry,--strip-all,--stack-first,-z,stack-size=524288,--max-memory=8388608\
    ${exports} ${sources} ${import.meta.dir}/bridge.c -o ${output}`;
  const binary = await Bun.file(output).arrayBuffer();
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(binary));
  if (imports.some(i => i.module !== "radish" || !["dispatch", "stop"].includes(i.name))) {
    throw new Error("Unexpected imports: " + JSON.stringify(imports));
  }
  await Bun.write(join(import.meta.dir, "lua.wasm"), binary);
  console.log(binary.byteLength, Bun.SHA256.hash(binary, "hex"));
} finally {
  await rm(temp, { recursive: true, force: true });
}
