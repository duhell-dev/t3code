--------------------------- MODULE DelegateResult ---------------------------
(* What the caller of a delegated task hears when the task's account refuses  *)
(* work, or when its agent ends a turn to move to the backup. The server      *)
(* holds that end back while the task can go on by itself and tells the       *)
(* caller once: the real result, or "failed" when nothing goes on. Telling    *)
(* takes the caller's lock and several reads, a move the task's own lock, so  *)
(* both overlap. `way` is what the accounts allow: "switch" now, "later" at   *)
(* a reset, "never" without a person. Runs are numbered by `n`.               *)
EXTENDS Naturals
CONSTANTS Bugs, MaxMoves, MaxChanges

VARIABLES
  run, n,     \* the latest run, and its number: "sent" (stored, not taken by the provider yet) |
              \* "running" | "refused" | "asked" | "done" | "lost" (a restart ended it unsent)
  way, changes,
  told,       \* what the caller heard: "nothing" | "failed" | "result"
  seen,       \* the run a reader saw, not judged yet: [run, n]
  telling,    \* judged, not written yet: "no" | "failed" | "result"
  react,      \* the server still has to look whether there is a result to tell
  dirty,      \* the worker looks at the task again
  command,    \* the worker decided to go on, not committed yet
  moving,     \* runs the worker goes on from, marked before the command (memory)
  released,   \* runs the worker gave up on (memory)
  settling,   \* the worker waits for the caller to be told
  cancelled, up,
  double      \* the task went on although its caller heard an end or cancelled it

world == <<way, changes>>
teller == <<seen, telling, react>>
worker == <<dirty, command, moving, released, settling>>
vars == <<run, n, world, told, teller, worker, cancelled, up, double>>
Has(bug) == bug \in Bugs
Nothing == [run |-> "none", n |-> 0]
Ended == run \in {"refused", "asked"}
Works == run \in {"sent", "running"}

Init == /\ run = "running" /\ n = 0 /\ way \in {"switch", "later", "never"} /\ changes = 0
        /\ told = "nothing" /\ seen = Nothing /\ telling = "no" /\ react = FALSE
        /\ dirty = FALSE /\ command = FALSE /\ moving = {} /\ released = {} /\ settling = FALSE
        /\ cancelled = FALSE /\ up = TRUE /\ double = FALSE

(* An account fills up, resets, signs in or out; the backup changes. *)
Accounts(w) ==
  /\ w # way /\ changes < MaxChanges /\ way' = w /\ changes' = changes + 1 /\ dirty' = TRUE
  /\ UNCHANGED <<run, n, told, teller, command, moving, released, settling, cancelled, up, double>>
Ends(how) ==
  /\ up /\ run = "running" /\ run' = how /\ react' = TRUE /\ dirty' = TRUE
  /\ UNCHANGED <<n, world, told, seen, telling, command, moving, released, settling, cancelled, up, double>>
Taken ==
  /\ up /\ run = "sent" /\ run' = "running"
  /\ UNCHANGED <<n, world, told, teller, worker, cancelled, up, double>>
(* The caller cancels, or a Stop reaches the task; marker and Stop commit together. *)
Cancel ==
  /\ up /\ told = "nothing" /\ seen = Nothing /\ telling = "no" /\ ~cancelled
  /\ cancelled' = TRUE /\ react' = TRUE /\ run' = IF Works THEN "done" ELSE run
  /\ UNCHANGED <<n, world, told, seen, telling, worker, up, double>>

Read ==
  /\ up /\ react /\ seen = Nothing /\ telling = "no"
  /\ react' = FALSE /\ seen' = [run |-> run, n |-> n]
  /\ UNCHANGED <<run, n, world, told, telling, worker, cancelled, up, double>>
(* Judged with what is stored and marked by now, not with what was read. *)
Held ==
  /\ ~Has("TellsAtOnce") /\ (~cancelled \/ Has("HoldsCancelled")) /\ seen.n \notin released
  /\ \/ seen.run = "refused"
     \/ seen.run = "asked" /\ (run = "asked" \/ (seen.n \in moving /\ ~Has("MarksLate")))
Judge ==
  /\ up /\ seen # Nothing /\ seen' = Nothing
  /\ telling' = IF told # "nothing" \/ seen.run \in {"sent", "running", "lost"} \/ Held THEN "no"
                ELSE IF seen.run = "refused" THEN "failed" ELSE "result"
  \* The worker waits for a read of its own, made after it gave up.
  /\ settling' = IF telling' = "no" /\ ~react THEN FALSE ELSE settling
  /\ UNCHANGED <<run, n, world, told, react, dirty, command, moving, released, cancelled, up, double>>
Write ==
  /\ up /\ telling # "no" /\ told' = telling /\ telling' = "no" /\ settling' = FALSE
  /\ double' = (double \/ Works)
  /\ UNCHANGED <<run, n, world, seen, react, dirty, command, moving, released, cancelled, up>>

Look ==
  /\ up /\ dirty /\ ~command /\ (~settling \/ Has("DoesNotWait")) /\ dirty' = FALSE
  /\ IF ~Ended \/ told # "nothing" \/ (run = "refused" /\ way = "later")
     THEN UNCHANGED <<command, moving, released, settling, react>>
     ELSE IF run = "asked" \/ way = "switch"
     THEN command' = TRUE /\ moving' = moving \cup {n} /\ UNCHANGED <<released, settling, react>>
     ELSE /\ released' = released \cup {n} /\ UNCHANGED <<command, moving>>
          /\ IF Has("OnlyReleases") THEN UNCHANGED <<settling, react>>
             ELSE settling' = TRUE /\ react' = TRUE
  /\ UNCHANGED <<run, n, world, told, seen, telling, cancelled, up, double>>
(* Checked again under the task's lock. *)
Commit ==
  /\ up /\ command /\ command' = FALSE
  /\ IF Ended /\ n < MaxMoves /\ ((told = "nothing" /\ ~cancelled) \/ Has("Blind"))
     THEN /\ run' = "sent" /\ n' = n + 1 /\ UNCHANGED moving
          /\ double' = (double \/ told # "nothing" \/ cancelled)
     ELSE moving' = moving \ {n} /\ UNCHANGED <<run, n, double>>
  /\ UNCHANGED <<world, told, teller, dirty, released, settling, cancelled, up>>

Crash == /\ up /\ changes < MaxChanges /\ changes' = changes + 1 /\ up' = FALSE
         /\ seen' = Nothing /\ telling' = "no" /\ react' = FALSE /\ dirty' = FALSE
         /\ command' = FALSE /\ moving' = {} /\ released' = {} /\ settling' = FALSE
         /\ UNCHANGED <<run, n, way, told, cancelled, double>>
(* The unsent message is sent again as the same run; ended, nobody goes on from it: the account  *)
(* already is the new one, and the run before it failed on the old one.                          *)
Restart == /\ ~up /\ up' = TRUE /\ react' = TRUE /\ dirty' = ~Has("ForgetsOnRestart")
           /\ run' = IF run = "sent" /\ Has("LosesUnsent") THEN "lost" ELSE run
           /\ UNCHANGED <<n, world, told, seen, telling, command, moving, released, settling,
                          cancelled, double>>

Next == \/ \E w \in {"switch", "later", "never"} : Accounts(w)
        \/ \E how \in {"refused", "asked", "done"} : Ends(how)
        \/ Taken \/ Cancel \/ Read \/ Judge \/ Write \/ Look \/ Commit \/ Crash \/ Restart
Spec == Init /\ [][Next]_vars /\ WF_vars(Read) /\ WF_vars(Judge) /\ WF_vars(Write) /\ WF_vars(Look)
        /\ WF_vars(Commit) /\ WF_vars(Restart) /\ WF_vars(Taken) /\ WF_vars(Ends("done"))

(* ---- what must hold ---- *)
NeverTwice == ~double
OnlyRealResults == told = "result" => run \in {"done", "asked"}
(* "Failed" is said only for a cancelled task, or once the worker found no way on. *)
FailedMeansOver == [][(telling' = "failed" /\ telling = "no") => (seen.n \in released \/ cancelled)]_vars
(* The caller hears something unless the task runs or waits for a reset. *)
CallerHears == (Ended /\ told = "nothing") ~>
                 (told # "nothing" \/ Works \/ way = "later" \/ n = MaxMoves)
(* A move that is stored is carried out, whenever the server ends. *)
MoveArrives == (run = "sent") ~> (run \notin {"sent", "lost"})
CancelEnds == cancelled ~> (told # "nothing")
=============================================================================
