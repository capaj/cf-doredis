import { registry } from "../bridge/server";
import { scriptCommands } from "./commands";
import module from "./lua.wasm";

for (const command of scriptCommands(module)) {
  registry.set(command.name, command);
}
export { default, RedisDO } from "../bridge/worker";
