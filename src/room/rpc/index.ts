// The managers are `@internal` classes. The tag on the re-exports removes these lines from the
// stripped core declarations too: a re-export of a removed class fails the declaration bundle.
/** @internal */
export { default as RpcClientManager } from './client/RpcClientManager';
export type { RpcClientManagerCallbacks } from './client/events';
/** @internal */
export { default as RpcServerManager } from './server/RpcServerManager';
export type { RpcServerManagerCallbacks } from './server/events';
export { type PerformRpcParams, RpcError, type RpcInvocationData } from './utils';
