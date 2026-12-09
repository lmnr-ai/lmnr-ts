/**
 * Copy-on-end for bridges that see the source SDK's live OpenTelemetry spans
 * (Langfuse, openinference): Laminar's processor never touches a span the
 * source SDK exports. `onStart` runs on a shadow whose writes are kept aside,
 * and `onEnd` gets a copy carrying the span's attributes, Laminar's and the
 * bridge's translation. Same model as lmnr-python's `ShadowSpan` /
 * `copy_span` (`bridges/shared/spans.py`).
 */
import {
  type Attributes,
  type AttributeValue,
  type Context,
  type Span,
} from "@opentelemetry/api";

import { type LaminarSpanProcessor } from "../../tracing/processor";

export type SdkSpan = Span & {
  name?: string;
  attributes?: Attributes;
  events?: unknown[];
  status?: { code?: number; message?: string };
  endTime?: unknown;
  // OTel JS v2+ / v1.
  parentSpanContext?: unknown;
  parentSpanId?: string;
  instrumentationScope?: { name?: string; version?: string };
  instrumentationLibrary?: { name?: string; version?: string };
};

const defineOwn = (target: object, key: PropertyKey, value: unknown) => {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};

/**
 * Run Laminar's `onStart` against a shadow of `span` (`Object.create(span)`
 * with its own attribute bag) and return the attributes it wrote: path, ids
 * path, sdk version, association properties. Throws what `onStart` throws.
 */
export const startShadow = (
  span: SdkSpan,
  parentContext: Context,
  processor: LaminarSpanProcessor,
): Record<string, AttributeValue> => {
  const laminarAttributes: Record<string, AttributeValue> = {};
  const shadowAttributes: Record<string, AttributeValue | undefined> = {
    ...(span.attributes ?? {}),
  };
  const shadow = Object.create(span) as SdkSpan;
  defineOwn(shadow, "attributes", shadowAttributes);
  const setAttribute = (key: string, value: AttributeValue | undefined) => {
    if (value !== undefined && value !== null) {
      laminarAttributes[key] = value;
      shadowAttributes[key] = value;
    }
    return shadow;
  };
  defineOwn(shadow, "setAttribute", setAttribute);
  defineOwn(shadow, "setAttributes", (attrs: Attributes) => {
    for (const [key, value] of Object.entries(attrs ?? {})) {
      setAttribute(key, value);
    }
    return shadow;
  });
  processor.onStart(shadow, parentContext);
  return laminarAttributes;
};

/**
 * Laminar's copy of a finished `span` (`Object.create(span)`): its
 * attributes, then `laminarAttributes`, then `translated`, where `undefined`
 * removes a key. With `errorMessage`, an `exception` event is added unless
 * the span has one: it is the one thing that marks a span failed in Laminar.
 */
export const endCopy = (
  span: SdkSpan,
  laminarAttributes: Record<string, AttributeValue>,
  translated: Record<string, AttributeValue | undefined>,
  errorMessage: string | undefined,
): SdkSpan => {
  const attributes: Record<string, AttributeValue | undefined> = {
    ...(span.attributes ?? {}),
    ...laminarAttributes,
    ...translated,
  };
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) delete attributes[key];
  }
  const copy = Object.create(span) as SdkSpan;
  defineOwn(copy, "attributes", attributes);
  const events = span.events ?? [];
  if (
    errorMessage !== undefined &&
    !events.some((e: any) => e?.name === "exception")
  ) {
    defineOwn(copy, "events", [
      ...events,
      {
        name: "exception",
        attributes: {
          "exception.type": "Error",
          "exception.message": errorMessage,
        },
        time: span.endTime,
        droppedAttributesCount: 0,
      },
    ]);
  }
  return copy;
};
