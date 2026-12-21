/**
 * The typed face of a MessagePort, for the main thread ↔ AudioWorklet protocols.
 *
 * `MessagePort.onmessage` hands out `MessageEvent<any>`, so a handler reading
 * `event.data.foo` is unchecked on both sides of the port. Each processor and its
 * host instead declare the protocol once as discriminated unions (`<engine>Protocol.ts`
 * next to this file, imported by both sides) and view the port through it:
 *
 *   const port = typedPort<RubberBandInMessage, RubberBandOutMessage>(this.port); // in the worklet: receives In, sends Out
 *   port.onmessage = (e) => { switch (e.data.type) { ... } };
 *
 *   const port = typedPort<RubberBandOutMessage, RubberBandInMessage>(node.port); // on the main thread: the other way round
 *   port.postMessage({ type: 'noteOn', data });                                  // payload checked against the union
 *
 * This is the one place the port's `any` is narrowed. A protocol type is a promise
 * about what the other side sends, not a runtime check: a message must still be
 * something the sender's own type allows.
 *
 * Real-time shared code (src/shared/rt/tsconfig.json): ES2022 only, so the port is
 * described structurally, not as the DOM's MessagePort.
 */

/** A MessagePort whose incoming messages are `In` and whose outgoing messages are `Out`. */
export interface TypedPort<In, Out = never> {
  /** Like MessagePort.onmessage, the return value is ignored: an async handler is fine. */
  onmessage: ((event: { readonly data: In }) => unknown) | null;
  postMessage(message: Out, transfer?: readonly object[]): void;
}

/** View `port` (a MessagePort, e.g. `this.port` / `node.port`) through a protocol. */
export function typedPort<In, Out = never>(port: object): TypedPort<In, Out> {
  return port as TypedPort<In, Out>;
}
