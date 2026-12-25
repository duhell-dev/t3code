--------------------------- MODULE DelegateResult ---------------------------
(* What the caller of a delegated task hears when the task's account refuses  *)
(* work. The server holds the failure back while the task can go on by itself *)
(* and tells the caller once: the real result, or "failed" when nothing goes  *)
(* on. Telling takes the caller's lock, a move the task's own lock, so both   *)
(* overlap. `way` is what the accounts allow: "switch" now, "later" at a      *)
(* reset, "never" without a person.                                           *)
EXTENDS Naturals
CONSTANTS Bugs, MaxMoves, MaxChanges

VARIABLES
  run,        \* the task's latest run: "running" | "refused" | "done"
  way, changes, moves,
  told,       \* what the caller heard: "nothing" | "failed" | "result"
  telling,    \* read, not written yet: "no" | "failed" | "result"
  react,      \* the server still has to look whether there is a result to tell
  dirty,      \* the worker looks at the task again
  command,    \* the worker decided to go on, not committed yet
  released,   \* the worker gave up on this run (memory)
  settling,   \* the worker waits for the caller to be told
  cancelled, up,
  double      \* the task went on after its caller heard "failed" or cancelled it

vars == <<run, way, changes, moves, told, telling, react, dirty, command, released, settling, cancelled, up, double>>
Has(bug) == bug \in Bugs

Init == /\ run = "running" /\ way \in {"switch", "later", "never"} /\ changes = 0 /\ moves = 0
        /\ told = "nothing" /\ telling = "no" /\ react = FALSE /\ dirty = FALSE /\ command = FALSE
        /\ released = FALSE /\ settling = FALSE /\ cancelled = FALSE /\ up = TRUE /\ double = FALSE

(* An account fills up, resets, signs in or out; the backup changes. *)
Accounts(w) ==
  /\ w # way /\ changes < MaxChanges /\ way' = w /\ changes' = changes + 1 /\ dirty' = TRUE
  /\ UNCHANGED <<run, moves, told, telling, react, command, released, settling, cancelled, up, double>>
Refused ==
  /\ up /\ run = "running" /\ run' = "refused" /\ react' = TRUE /\ dirty' = TRUE /\ released' = FALSE
  /\ UNCHANGED <<way, changes, moves, told, telling, command, settling, cancelled, up, double>>
Finishes ==
  /\ up /\ run = "running" /\ run' = "done" /\ react' = TRUE
  /\ UNCHANGED <<way, changes, moves, told, telling, dirty, command, released, settling, cancelled, up, double>>
(* The caller cancels, or a Stop reaches the task; marker and Stop commit together. *)
Cancel ==
  /\ up /\ told = "nothing" /\ telling = "no" /\ ~cancelled /\ cancelled' = TRUE /\ react' = TRUE
  /\ run' = IF run = "running" THEN "done" ELSE run
  /\ UNCHANGED <<way, changes, moves, told, telling, dirty, command, released, settling, up, double>>

Holds == run = "refused" /\ ~released /\ (~cancelled \/ Has("HoldsCancelled")) /\ ~Has("TellsAtOnce")
Read ==
  /\ up /\ react /\ telling = "no" /\ react' = FALSE
  /\ telling' = IF told # "nothing" \/ run = "running" \/ Holds THEN "no"
                ELSE IF run = "done" THEN "result" ELSE "failed"
  /\ settling' = IF telling' = "no" THEN FALSE ELSE settling
  /\ UNCHANGED <<run, way, changes, moves, told, dirty, command, released, cancelled, up, double>>
Write ==
  /\ up /\ telling # "no" /\ told' = telling /\ telling' = "no" /\ settling' = FALSE
  /\ double' = (double \/ (telling = "failed" /\ run = "running"))
  /\ UNCHANGED <<run, way, changes, moves, react, dirty, command, released, cancelled, up>>

Look ==
  /\ up /\ dirty /\ ~command /\ (~settling \/ Has("DoesNotWait")) /\ dirty' = FALSE
  /\ IF run # "refused" \/ (told # "nothing" /\ ~Has("ForgetsTold"))
     THEN UNCHANGED <<command, released, settling, react>>
     ELSE CASE way = "switch" -> command' = TRUE /\ UNCHANGED <<released, settling, react>>
            [] way = "later" -> UNCHANGED <<command, released, settling, react>>
            [] way = "never" -> /\ released' = TRUE /\ UNCHANGED command
                                /\ IF Has("OnlyReleases") THEN UNCHANGED <<settling, react>>
                                   ELSE settling' = TRUE /\ react' = TRUE
  /\ UNCHANGED <<run, way, changes, moves, told, telling, cancelled, up, double>>
(* Checked again under the task's lock. *)
Commit ==
  /\ up /\ command /\ command' = FALSE
  /\ IF run = "refused" /\ moves < MaxMoves /\ ((told = "nothing" /\ ~cancelled) \/ Has("Blind"))
     THEN /\ run' = "running" /\ moves' = moves + 1 /\ released' = FALSE
          /\ double' = (double \/ told = "failed" \/ cancelled)
     ELSE UNCHANGED <<run, moves, released, double>>
  /\ UNCHANGED <<way, changes, told, telling, react, dirty, settling, cancelled, up>>

Crash == /\ up /\ changes < MaxChanges /\ changes' = changes + 1 /\ up' = FALSE
         /\ telling' = "no" /\ react' = FALSE /\ dirty' = FALSE /\ command' = FALSE
         /\ released' = FALSE /\ settling' = FALSE
         /\ UNCHANGED <<run, way, moves, told, cancelled, double>>
Restart == /\ ~up /\ up' = TRUE /\ react' = TRUE /\ dirty' = ~Has("ForgetsOnRestart")
           /\ UNCHANGED <<run, way, changes, moves, told, telling, command, released, settling, cancelled, double>>

Next == \/ \E w \in {"switch", "later", "never"} : Accounts(w)
        \/ Refused \/ Finishes \/ Cancel \/ Read \/ Write \/ Look \/ Commit \/ Crash \/ Restart
Spec == Init /\ [][Next]_vars /\ WF_vars(Read) /\ WF_vars(Write) /\ WF_vars(Look) /\ WF_vars(Commit)
        /\ WF_vars(Restart) /\ WF_vars(Finishes)

(* ---- what must hold ---- *)
NeverTwice == ~double
OnlyRealResults == told = "result" => run = "done"
(* "Failed" is said only for a cancelled task, or once the worker found no way on. *)
FailedMeansOver == [][(telling' = "failed" /\ telling = "no") => (released \/ cancelled)]_vars
(* The caller hears something unless the task runs or waits for a reset. *)
CallerHears == (run = "refused" /\ told = "nothing") ~>
                 (told # "nothing" \/ run = "running" \/ way = "later" \/ moves = MaxMoves)
CancelEnds == cancelled ~> (told # "nothing")
=============================================================================
