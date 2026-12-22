import type { Rpc } from "@opencode/plugin";
import { RPC_DEFINITION as definition } from "@procscope/protocol";
export { RPC_ID } from "@procscope/protocol";
export const RPC_DEFINITION: typeof definition = definition satisfies Rpc.PortableDefinition;
export type * from "@procscope/protocol";
