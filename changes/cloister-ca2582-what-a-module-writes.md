### 2027-01 — `inspect` reads what a Terraform module writes (`cloister-ca2582`)

A plan says what each value is taken from: written out in the source, a
variable, or another resource. `cloister inspect` read that for the root
module alone. It now reads it in every module, and of what `count` or
`for_each` makes. What a module is given, and what it puts out, is followed to
where it comes from.

So a call from a program in a module is found in the first plan, before any
address is known, and a grant that a module makes is joined to its service
there. A draft has the text of such a program's variables where the source
writes it out. Text that a module is given is drafted too, and the header says
to check it, since another environment may give the module another.

**Upgrade.** A check of a plan that has modules, or resources made by `count`
or `for_each`, may have findings it did not have. A call is found before the
apply, where it was found after. Of a program that has a sensitive variable,
each variable is known by its name, and each call. What `cluster.toml` does
not declare of these is `undeclared`, and `inspect --draft` writes the rows
for it.
