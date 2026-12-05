// House style, enforced: values are total (Option, not null/undefined), types are matched (switch, not typeof),
// and a function has one exit in tail position (no guard-clause returns).
import { eslintCompatPlugin } from "@oxlint/plugins";

type Node = { type: string; parent: Node; [k: string]: unknown };
type Ctx = { report: (d: { node: Node; message: string }) => void };

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const last = (xs: unknown): unknown => (Array.isArray(xs) ? xs[xs.length - 1] : undefined);

// A return is in tail position when nothing can run after it in its function.
const inTail = (node: Node): boolean => {
  const p = node.parent;
  switch (p.type) {
    case "BlockStatement":
      return last(p["body"]) === node && (FUNCTIONS.has(p.parent.type) || inTail(p));
    case "IfStatement":
      return p["alternate"] != null && inTail(p);
    case "SwitchCase":
      return last(p["consequent"]) === node && inTail(p.parent);
    default:
      return false;
  }
};

const rule = (message: string, visitors: (report: (node: Node) => void) => Record<string, (node: Node) => void>) => ({
  meta: { type: "problem" as const, schema: [] },
  create: (ctx: Ctx) => visitors((node) => ctx.report({ node, message })),
});

export default eslintCompatPlugin({
  meta: { name: "house" },
  rules: {
    "no-null": rule("no null or undefined: use Option (src/core/option.ts)", (report) => ({
      Literal: (n) => (n["raw"] === "null" ? report(n) : undefined),
      Identifier: (n) => (n["name"] === "undefined" ? report(n) : undefined),
      TSNullKeyword: report,
      TSUndefinedKeyword: report,
    })),
    "no-optional": rule("no optional members, ?. or ??: use Option", (report) => ({
      TSPropertySignature: (n) => (n["optional"] === true ? report(n) : undefined),
      ChainExpression: report,
      LogicalExpression: (n) => (n["operator"] === "??" ? report(n) : undefined),
      Identifier: (n) => (n["optional"] === true ? report(n) : undefined),
    })),
    "no-typeof": rule("no runtime typeof: decode at the edge (src/core/decode.ts), then match on tags", (report) => ({
      UnaryExpression: (n) => (n["operator"] === "typeof" ? report(n) : undefined),
    })),
    "no-early-return": rule("no early return: one exit, in tail position", (report) => ({
      ReturnStatement: (n) => (inTail(n) ? undefined : report(n)),
    })),
  },
});
