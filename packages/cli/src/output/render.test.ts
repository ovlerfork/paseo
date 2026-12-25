import { expect, it } from "vitest";
import { renderError, toCommandError } from "./render.js";
import { renderTable } from "./table.js";

it("preserves the message of an Error with an RPC code in JSON output", () => {
  const error = Object.assign(new Error("Plugin requires Paseo >=0.8.0. Your daemon is 0.7.2."), {
    code: "handler_error",
    requestId: "request-1",
  });
  expect(JSON.parse(renderError(toCommandError(error), { format: "json" }))).toEqual({
    error: {
      code: "handler_error",
      requestId: "request-1",
      message: "Plugin requires Paseo >=0.8.0. Your daemon is 0.7.2.",
    },
  });
});

it("aligns the columns of a table by what its cells show", () => {
  const table = renderTable(
    {
      type: "list",
      data: [
        { name: "\u001b[31mred\u001b[39m", state: "on" },
        { name: "a longer name", state: "off" },
      ],
      schema: {
        idField: "name",
        columns: [
          { header: "NAME", field: "name" },
          { header: "STATE", field: "state" },
        ],
      },
    },
    { format: "table", noColor: true, noHeaders: false, quiet: false },
  );
  expect(table.split("\n")).toEqual([
    "NAME           STATE",
    "\u001b[31mred\u001b[39m            on   ",
    "a longer name  off  ",
  ]);
});
