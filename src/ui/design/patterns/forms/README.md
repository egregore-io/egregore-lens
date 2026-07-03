# Form Primitives

Use `FormField` for the repeated vertical label + control + optional error
structure. Keep feature-specific input components and visual classes at the
call site through the slot props; the primitive owns the field shell only.

For controls that need detached label semantics, render `as="div"` and pass
`labelAs="label"` with `labelProps={{ htmlFor: controlId }}`.
