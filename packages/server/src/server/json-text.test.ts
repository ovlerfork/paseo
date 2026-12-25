import { expect, test } from "vitest";

import { JsonText, stringifyWithJsonText } from "./json-text.js";

test("copies JSON text into a message as it is, whatever it holds", () => {
  const texts = ['[ {"title":"$& \\"quoted\\" $1"} ]', "[]"];
  const [first, second] = texts.map((text) => new JsonText(text));
  const message = { type: "list", first, note: "between", second };

  expect(stringifyWithJsonText(message)).toBe(
    `{"type":"list","first":${texts[0]},"note":"between","second":${texts[1]}}`,
  );
  // A log or another serializer gets the same value.
  expect(JSON.parse(JSON.stringify(message))).toEqual(JSON.parse(stringifyWithJsonText(message)));
});
