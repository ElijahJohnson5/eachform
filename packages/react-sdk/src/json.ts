/** Plain JSON as delivered by the host route (resource outputs, records, slot context). */
export type JsonValue = string | number | boolean | null | JsonArray | JsonObject;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
export type JsonArray = readonly JsonValue[];
