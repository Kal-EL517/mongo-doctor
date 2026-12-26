---
description: Save this project's details for the MongoDB doctor
---

1. Call `get_project` and show what is already saved.
2. Ask the user, in their language: what the project does, which collections matter most (and why), and whether it is read heavy, write heavy or balanced.
3. Do not guess. When all three are answered, call `save_project`.
4. Do not put passwords, connection strings or customer data in the definition.
