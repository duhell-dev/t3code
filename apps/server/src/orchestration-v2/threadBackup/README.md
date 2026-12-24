# Model of the backup account

`ThreadBackup.tla` models how a thread names a backup account and moves to it
(`../ThreadBackup.ts`, `../ProviderFailover.ts`, `../ProviderFailoverWorker.ts`,
`../ThreadFailoverCommands.ts`). Read it before you change when a thread moves: the hard part is
what happens between the worker's look and the command, and in a restart.

Run it with TLC (`tla2tools.jar` from the TLA+ project, not part of this repository or its CI):

```sh
java -cp tla2tools.jar tlc2.TLC -config one-thread.cfg ThreadBackup.tla
```

`one-thread`, `prepared` and `next-backup` take seconds. `liveness` takes several minutes. All pass.

Putting a name into `Bugs` switches one rule off. The model must then fail; each has a test against
the real code in `../ProviderFailoverWorker.test.ts`.

| Name                 | Rule it removes                                                        | What fails              |
| -------------------- | ---------------------------------------------------------------------- | ----------------------- |
| `Blind`              | The command is refused once the thread moved on                        | `NobodyOverruled`       |
| `IgnoresNewBackup`   | The command is refused once another backup is set                      | `NobodyOverruled`       |
| `KeepsRequest`       | A person's switch withdraws the agent's request to move                | `NobodyOverruled`       |
| `AlwaysMoves`        | A thread stays when its own account works again                        | `NeverGroundless`       |
| `NoSwap`             | Landing on the backup makes the old account the backup                 | `BackupIsAnother`       |
| `QueueStays`         | Queued messages move with the thread                                   | `QueueNeverDragsBack`   |
| `KeepsOldAsBackup`   | A move names another usable account as the next backup (`next-backup`) | `MoveNamesUsableBackup` |
| `WaitsForBackground` | Background work does not hold the move                                 | `NeverStranded`         |
| `DeafToBackup`       | A new backup wakes a waiting thread                                    | `NeverStranded`         |
| `DeafToSwitch`       | A person's switch wakes a waiting thread                               | `NeverStranded`         |
| `DeafToReset`        | A reset wakes a waiting thread                                         | `NeverStranded`         |
| `Forgets`            | A start reads the waiting threads back                                 | `NeverStranded`         |
| `Split`              | Account and continuing run commit together                             | `NeverStranded`         |

What it cannot see: whether a usage reading is right, how long anything takes, what the provider does
with ended work, and whether the code follows the model. `Prepared` assumes a managing service that
clears an account as a backup before it fills up; this repository only has the tools for one.
