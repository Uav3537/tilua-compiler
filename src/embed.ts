/**
 * A Luau module of the project -> a module of the bundle.
 *
 * Its code is kept as it is written, but for two things. Types are left out: a
 * module's body becomes a function's, where Luau takes no `export type`, a type
 * read through a `require` names nothing once that is no `require` any more, and
 * a Lua other than Luau has none. And each `require` of a module that is in the
 * bundle too is a call of the bundle's own.
 */
import type * as L from "luau-parser"
import * as luau from "./luau.js"
import type { SourceOrigin } from "./linemap.js"

/** What a type is written in, in a node that is not one. */
const TYPES = new Set(["typeAnnotation", "varargTypeAnnotation", "returnType", "typeArguments"])

const isTypeStatement = (node: { type?: unknown }): boolean =>
    node.type === "TypeAliasStatement" || node.type === "ExportTypeAliasStatement" || node.type === "TypeFunctionStatement"

const givesMany = (e: L.Expression): boolean =>
    e.type === "CallExpression" || e.type === "MethodCallExpression" || e.type === "VarargExpression"

/** The statements of `program`, copied. `required` answers what a `require` of
 *  a module in the bundle is written as, and `origins` is told where each node
 *  came from in `file`. */
export function embedLuau(
    program: L.Program,
    file: string,
    required: (call: L.CallExpression) => L.Expression | undefined,
    origins: WeakMap<object, SourceOrigin>,
): { statements: L.Statement[]; returns: boolean } {
    const from = <N extends object>(made: N, node: { line?: { start: number; end: number } }): N => {
        if (node.line) origins.set(made, { file, line: node.line.start, end: node.line.end })
        return made
    }
    const copy = <T>(value: T): T => {
        if (!value || typeof value !== "object") return value
        if (Array.isArray(value)) return value.filter(item => !item || !isTypeStatement(item)).map(copy) as T
        const node = value as T & L.Expression
        if (node.type === "TypeAssertionExpression" || node.type === "TypeInstantiationExpression") {
            const inner = copy(node.expression)
            // `f() :: T` is one value.
            return (node.type === "TypeAssertionExpression" && givesMany(inner) ? from(luau.parenthesized(inner), node) : inner) as T
        }
        if (node.type === "CallExpression") {
            const call = required(node)
            if (call) return from(call, node) as T
        }
        const out: Record<string, unknown> = {}
        for (const key in node) {
            if (TYPES.has(key)) continue
            const child = (node as unknown as Record<string, unknown>)[key]
            out[key] = key === "line" || key === "column" ? child : key === "generics" ? [] : copy(child)
        }
        // `const` is for Luau's own check of the file, which it has had.
        delete out.isConst
        delete out.isExported
        return (typeof node.type === "string" ? from(out, node) : out) as T
    }
    const statements = copy(program.body.statements)
    // `export local x` has the file return a table of what it exports.
    const exported = program.body.statements.flatMap(s =>
        s.type === "LocalStatement" && s.isExported ? s.names.map(n => n.name)
            : s.type === "LocalFunctionStatement" && s.isExported ? [s.name.name] : [])
    if (exported.length) statements.push(luau.returns([luau.table(exported.map(name => luau.field(name, luau.identifier(name))))]))
    return { statements, returns: returnsValue(statements) }
}

/** Does a chunk of `statements` return anything, anywhere? A function in it
 *  returns for itself. */
function returnsValue(node: unknown): boolean {
    if (!node || typeof node !== "object") return false
    if (Array.isArray(node)) return node.some(returnsValue)
    const { type, arguments: given } = node as { type?: string; arguments?: unknown[] }
    if (type === "ReturnStatement") return given!.length > 0
    if (type === "FunctionBody") return false
    return Object.entries(node).some(([key, child]) => key !== "line" && key !== "column" && returnsValue(child))
}
