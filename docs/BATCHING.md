# Two-order route batching

A rider can hold several independent assignments. A batch requires a shared custody interval, a shorter remaining journey and bounded delay for both customers. The worker checks the nearest eligible rider after reserving a slot. Acceptance repeats the calculation under the rider profile lock and commits any route with the second assignment.

Each writer locks its own order first. The profile serializes changes to accepted work. A fresh read of the partner uses MVCC without taking another order lock. A partial unique index permits one active route per rider. A third acceptance dissolves that route to avoid giving guidance that ignores other work. All assignments keep their original slots.

The planner compares the six legal stop sequences with the shortest sequential alternative. It uses immutable order locations and a fresh rider fix. A route is advisory. Legal lifecycle changes remove completed stops and terminal changes close the batch.
