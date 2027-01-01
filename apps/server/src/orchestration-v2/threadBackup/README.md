# Models of the backup account

`ThreadBackup.tla` models how a thread names a backup account and moves to it
(`../ThreadBackup.ts`, `../ProviderFailover.ts`, `../ProviderFailoverWorker.ts`,
`../ThreadFailoverCommands.ts`). Read it before you change when a thread moves: the hard part is
what happens between the worker's look and the command, and in a restart.

`DelegateResult.tla` models what the caller of a delegated task hears when the task's account is
full (`../FailoverSignals.ts`): the real result once, and a failure only when nothing goes on.

`HelperWaits.tla` models how that caller learns, once per wait, that every account of the task is full
(`../HelperWaits.ts`): as a message, or as the answer of the call it blocks in.

Run it with TLC (`tla2tools.jar` from the TLA+ project, not part of this repository or its CI):

```sh
java -cp tla2tools.jar tlc2.TLC -config one-thread.cfg ThreadBackup.tla
java -cp tla2tools.jar tlc2.TLC -config delegate.cfg DelegateResult.tla
java -cp tla2tools.jar tlc2.TLC -config helper-waits.cfg HelperWaits.tla
```

`list` takes about four minutes, every other one one or two. All pass. `liveness` has two accounts;
with three it did not finish in twenty minutes. In `list`, `paid` and
`next-backup-paid` one of the three accounts bills per request. `Lists` holds the account orders a
run starts with; in `list` a person also changes the order while threads fail and wait. Every run
starts with any plan as the backup, listed or not, as an earlier version may have left it.

Putting a name into `Bugs` switches one rule off. The model must then fail; each has a test against
the real code in `../ProviderFailoverWorker.test.ts`.

| Name                 | Rule it removes                                                          | What fails              |
| -------------------- | ------------------------------------------------------------------------ | ----------------------- |
| `Blind`              | The command is refused once the thread moved on                          | `NobodyOverruled`       |
| `IgnoresNewBackup`   | The command is refused once another backup is set                        | `NobodyOverruled`       |
| `KeepsRequest`       | A person's switch withdraws the agent's request to move                  | `NobodyOverruled`       |
| `AlwaysMoves`        | A thread stays when its own account works again                          | `NeverGroundless`       |
| `NoSwap`             | Landing on the backup makes the old account the backup                   | `BackupIsAnother`       |
| `QueueStays`         | Queued messages move with the thread                                     | `QueueNeverDragsBack`   |
| `KeepsOldAsBackup`   | A move names another usable account as the next backup (`next-backup`)   | `MoveNamesUsableBackup` |
| `WaitsForBackground` | Background work does not hold the move                                   | `NeverStranded`         |
| `DeafToBackup`       | A new backup wakes a waiting thread                                      | `NeverStranded`         |
| `DeafToSwitch`       | A person's switch wakes a waiting thread                                 | `NeverStranded`         |
| `DeafToReset`        | A reset wakes a waiting thread                                           | `NeverStranded`         |
| `Forgets`            | A start reads the waiting threads back                                   | `NeverStranded`         |
| `Split`              | Account and continuing run commit together                               | `NeverStranded`         |
| `IgnoresList`        | The server names only accounts on the list (`list`)                      | `ServerNamesListed`     |
| `KeepsStray`         | A backup it gave outside the list does not count (`list`)                | `NeverStrays`           |
| `DecidesFirst`       | Such a backup is replaced before the move is decided (`list`)            | `NeverStranded`         |
| `PaidNotLast`        | A listed paid account waits until no listed plan is free (`paid`)        | `PaidComesLast`         |
| `PicksPaid`          | The server names no paid account outside the list (`next-backup-paid`)   | `ServerNamesListed`     |
| `SwapKeepsAny`       | The account a thread leaves is its backup only as a listed plan (`paid`) | `ServerNamesListed`     |
| `ToolSetsPaid`       | An agent cannot set an unlisted paid account (`next-backup-paid`)        | `NeverStrays`           |

The same for `DelegateResult.tla`:

| Name               | Rule it removes                                                    | What fails        |
| ------------------ | ------------------------------------------------------------------ | ----------------- |
| `TellsAtOnce`      | A failure is held while the task can go on                         | `FailedMeansOver` |
| `OnlyReleases`     | Giving up tells the caller right away                              | `NeverTwice`      |
| `DoesNotWait`      | The worker looks again only after the caller was told              | `NeverTwice`      |
| `Blind`            | The move is refused once the caller was told or cancelled the task | `NeverTwice`      |
| `HoldsCancelled`   | A cancelled task waits for no account                              | `CancelEnds`      |
| `MarksLate`        | A run is marked before the command that goes on from it            | `NeverTwice`      |
| `ForgetsOnRestart` | A start looks at the held tasks again                              | `CallerHears`     |
| `LosesUnsent`      | A start sends the message of a move again until a provider took it | `MoveArrives`     |

And for `HelperWaits.tla`:

| Name            | Rule it removes                                                   | What fails         |
| --------------- | ----------------------------------------------------------------- | ------------------ |
| `NoClaim`       | A message and an answering call exclude each other                | `OncePerWait`      |
| `NoFixedId`     | The message's id names the wait, so a restart sends no second one | `OncePerWait`      |
| `AsksNoLine`    | A start tells only what the thread does not show yet              | `OncePerWait`      |
| `AnswersFirst`  | The thread shows the wait before a call answers with it           | `OncePerWait`      |
| `TrustsTheCall` | A wait stays owed until the blocking call took it                 | `NobodyForgets`    |
| `LeavesNotice`  | An unread message goes once the task goes on                      | `NeverAfterResult` |
| `ResultFirst`   | It goes before the task can end                                   | `NeverAfterResult` |
| `ForgetsWake`   | A call that ended with a wait lets the result wake the caller     | `ResultArrives`    |

A run an agent or a schedule starts can wait for its account before it ever runs (`../DelegateLaunches.ts`).
The models know only failed runs, so `../BlockedStarts.ts` ends such a start as refused by its account
once that is full and the backup works; from there it is a failed run like any other. While neither
works the run keeps waiting where it is.

What it cannot see: whether a usage reading is right, how long anything takes, what the provider does
with ended work, and whether the code follows the model. `Prepared` assumes a managing service that
clears an account as a backup before it fills up; this repository only has the tools for one.
