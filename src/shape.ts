/**
 * What of a file's code its exports' types can depend on.
 *
 * Most edits are inside a function that says what it returns, or returns
 * nothing: no other file can tell. Seeing that in the code alone saves working
 * out the types of everything the file imports only to find them the same.
 */
import type { Program } from "@tilua/parser"

/** `program` as text, but where things stand in it, and the insides of the
 *  functions whose types their bodies have no say in. Two versions of a file
 *  with the same shape, and the same imports, export the same. */
export function shapeOf(program: Program): string {
    return JSON.stringify(program.body, function (this: { type?: string; returnType?: unknown; predicate?: unknown }, key, value: unknown) {
        if (key === "line" || key === "column") return undefined
        if (key === "body" && this.type === "FunctionBody") {
            const { returned, exits, written } = insideOf(value)
            // With no type written it returns what its `return`s do.
            if (this.returnType || this.predicate || !returned) return { exits, written }
        }
        return value
    })
}

/** What a function's body does that shows outside: whether it returns a value,
 *  whether it returns at all, and what it writes to — a variable of the file
 *  that a function writes to is not narrowed the way another is. */
function insideOf(body: unknown): { returned: boolean; exits: boolean; written: unknown[] } {
    const found = { returned: false, exits: false, written: [] as unknown[] }
    const visit = (value: unknown, nested: boolean): void => {
        if (!value || typeof value !== "object") return
        if (Array.isArray(value)) {
            for (const item of value) visit(item, nested)
            return
        }
        const node = value as Record<string, unknown> & { type?: string }
        if (node.type === "ReturnStatement" && !nested) {
            found.exits = true
            if (Object.keys(node).some(key => key !== "type" && key !== "line" && key !== "column" && hasValue(node[key]))) found.returned = true
        }
        if (node.type === "FunctionDeclarationStatement") found.written.push(node.target)
        if (node.type === "AssignmentStatement" || node.type === "CompoundAssignmentStatement") found.written.push(node.targets ?? node.target)
        const inner = nested || node.type === "FunctionBody"
        for (const key in node) if (key !== "line" && key !== "column") visit(node[key], inner)
    }
    visit(body, false)
    return found
}

const hasValue = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null)
