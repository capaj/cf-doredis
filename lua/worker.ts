import { registry } from "../src/commands";
import type { CommandSpec } from "../src/commands/spec";
import { scriptCommands } from "./commands";
import module from "./lua.wasm";

for (const command of scriptCommands(module)) {
  (registry as Map<string, CommandSpec>).set(command.name, command);
}
export { default, RedisDO } from "../src/worker";
