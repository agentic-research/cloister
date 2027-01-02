### 2027-01 — A draft may keep each value that the plan shows (`cloister-ca2582`)

`cloister inspect --draft` writes the text of a variable only where the plan
shows that the configuration writes it out. A plan does not show that of a
variable in a `dynamic` block, so the draft of such a program named its
variables and had none of their texts.

- **`--draft --with-values` writes each of them**, as `--env` has it. The
  header names them by bundle: check that each is right in every environment,
  and that none is a secret which your configuration does not mark sensitive.
  One that is marked so is not read, and never written.
- Without the flag a draft is as before, and its header says what the flag
  would add.
- The variables that one reason leaves out are in one note, where each had its
  own. A note says where a value is missing because it is marked sensitive, or
  known only after apply.
