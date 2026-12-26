---------------------------- MODULE ThreadBackup ----------------------------
(* Every thread runs on one provider account and names one backup account.    *)
(* A run that fails on an unusable ("full") account moves the thread to its   *)
(* backup and names the next backup in the same step. When the backup is      *)
(* unusable too, the server does not pick another account: the thread waits   *)
(* until one of the two resets or a managing session or service sets another  *)
(* backup, ideally before the account fills up (Prepared).                    *)
(* The worker reads the state (Decide) and later sends one command (Commit);  *)
(* everything may happen in between, including a restart.                     *)
(* `listed` is the account order a person wrote down: the server names only   *)
(* these on its own, so a thread may have no backup. A backup somebody set    *)
(* (`byHand`) counts whether it is listed or not. One the server gave before  *)
(* it knew the list is replaced or cleared, and never moved to.               *)
(* `Paid` accounts bill per request: the server names a listed one only while *)
(* no listed plan is free.                                                    *)
(* `Bugs` switches single rules off; README.md says what each one breaks.     *)
EXTENDS FiniteSets, Naturals
CONSTANTS Threads, Accounts, Paid, None, Bugs, MaxResets, MaxEdits, Lists, Prepared

VARIABLES
  account, backup,  \* per thread
  byHand,           \* somebody set this backup, the server did not
  listed, edits,    \* the account order (as a set); changes to it so far (bounds the model)
  full, resets,     \* accounts that refuse work now; resets so far (bounds the model)
  run, runOn,       \* latest run: "idle" | "running" | "failed", and its account
  background,       \* work inside the provider session outlives the run
  queued,           \* account a waiting message is pinned to, or None
  request,          \* the agent asked to move to its backup
  known, awake,     \* the worker has this failure on its list / looks at it again
  command,          \* decided, not committed: [from, to, next, asked, strays] or None
  half,             \* switched, continuation not sent yet (only with "Split")
  up,               \* the server runs
  moved, left,      \* who set `account` last; the account failover moved away from
  asked,            \* account the agent wanted to leave
  groundless, overruled, draggedBack,
  strayed           \* a move went to an account neither listed nor set by hand when it was decided,
                    \* or an agent set a paid one a person never named

place == <<account, backup, byHand>>
world == <<full, resets, listed, edits>>
latest == <<run, runOn, background, queued>>
worker == <<known, awake, command, half>>
ghosts == <<moved, left, asked, groundless, overruled, draggedBack, strayed>>
vars == <<place, world, latest, request, worker, up, ghosts>>

Has(bug) == bug \in Bugs
Free == Accounts \ full
Plans == Accounts \ Paid
FreePlans == Free \ Paid
Usable(a) == a # None /\ a \notin full
ListedPlans == IF Has("IgnoresList") THEN Plans ELSE listed \ Paid
(* What the server may name on its own: a free listed plan, else a free listed paid account. *)
Picks(own) ==
  LET plans == (ListedPlans \ full) \ {own}
      paid == ((listed \cap Paid) \ full) \ {own} IN
  IF Has("PicksPaid") THEN plans \cup ((Paid \ full) \ {own})
  ELSE IF Has("PaidNotLast") THEN plans \cup paid
  ELSE IF plans # {} THEN plans ELSE paid
(* The account a thread leaves becomes its backup only as a listed plan. *)
Unasked(a) == IF Has("SwapKeepsAny") \/ a \in ListedPlans THEN a ELSE None
(* Whether the stored backup counts. A paid one the server gave is dropped once a plan is free. *)
Counts(t) ==
  /\ backup[t] # None
  /\ \/ byHand[t]
     \/ backup[t] \in ListedPlans
     \/ backup[t] \in listed \cap Paid /\ (backup[t] \in Picks(account[t]) \/ Picks(account[t]) = {})
     \/ Has("KeepsStray")
MustCover(t) == ~Counts(t) /\ (backup[t] # None \/ Picks(account[t]) # {})
Standing(t) == IF Counts(t) THEN backup[t] ELSE None
Set(f, t, v) == [f EXCEPT ![t] = v]
All(v) == [t \in Threads |-> v]

(* A person or a pinned message changed the account: landing on the backup swaps the two. *)
Swap(t, to) == IF backup[t] = to /\ ~Has("NoSwap") THEN Unasked(account[t]) ELSE backup[t]
SwapHand(t, to) == byHand[t] /\ backup[t] # to
(* A request to move belongs to the account it was made on. *)
Forget(t, changes) == IF changes /\ ~Has("KeepsRequest") THEN Set(request, t, FALSE) ELSE request

Init ==
  /\ account \in [Threads -> Accounts]
  (* Any plan: an earlier version gave backups without looking at the list. *)
  /\ backup \in {b \in [Threads -> Plans \cup {None}] : \A t \in Threads : b[t] # account[t]}
  /\ byHand = All(FALSE)
  /\ listed \in Lists /\ edits = 0
  /\ full = {} /\ resets = 0
  /\ run = All("idle") /\ runOn = account /\ background = All(FALSE) /\ queued = All(None)
  /\ request = All(FALSE)
  /\ known = All(FALSE) /\ awake = All(TRUE) /\ command = All(None) /\ half = All(FALSE)
  /\ up = TRUE
  /\ moved = All("start") /\ left = All(None) /\ asked = All(None)
  /\ groundless = FALSE /\ overruled = FALSE /\ draggedBack = FALSE /\ strayed = FALSE

(* ---- the world ---- *)
BecomesFull(a) ==
  /\ a \notin full /\ full' = full \cup {a}
  /\ Prepared => \A t \in Threads :
       (backup[t] = a \/ (account[t] = a /\ ~Usable(Standing(t)))) => FreePlans \ {a, account[t]} = {}
  /\ UNCHANGED <<place, resets, listed, edits, latest, request, worker, up, ghosts>>
Reset(a) ==
  /\ a \in full /\ resets < MaxResets
  /\ full' = full \ {a} /\ resets' = resets + 1
  /\ awake' = IF Has("DeafToReset") THEN awake ELSE All(TRUE)
  /\ UNCHANGED <<place, listed, edits, latest, request, known, command, half, up, ghosts>>
RunFails(t) ==
  /\ up /\ run[t] = "running" /\ runOn[t] \in full
  /\ run' = Set(run, t, "failed") /\ known' = Set(known, t, TRUE) /\ awake' = Set(awake, t, TRUE)
  /\ UNCHANGED <<place, world, runOn, background, queued, request, command, half, up, ghosts>>
RunEnds(t) ==
  /\ up /\ run[t] = "running" /\ runOn[t] \notin full
  /\ run' = Set(run, t, "idle")
  /\ UNCHANGED <<place, world, runOn, background, queued, request, worker, up, ghosts>>
StartsBackground(t) ==
  /\ up /\ run[t] = "running" /\ ~background[t]
  /\ background' = Set(background, t, TRUE)
  /\ UNCHANGED <<place, world, run, runOn, queued, request, worker, up, ghosts>>
(* The worker's list lives in memory; a start reads it back from the database. *)
Crash ==
  /\ up /\ up' = FALSE
  /\ command' = All(None) /\ known' = All(FALSE) /\ half' = All(FALSE) /\ background' = All(FALSE)
  /\ UNCHANGED <<place, world, run, runOn, queued, request, awake, ghosts>>
Restart ==
  /\ ~up /\ up' = TRUE
  /\ known' = [t \in Threads |-> run[t] = "failed" /\ ~Has("Forgets")]
  /\ awake' = All(TRUE)
  /\ UNCHANGED <<place, world, latest, request, command, half, ghosts>>

(* ---- people ---- *)
EditsList(a) ==
  /\ edits < MaxEdits /\ edits' = edits + 1
  /\ listed' = IF a \in listed THEN listed \ {a} ELSE listed \cup {a}
  /\ awake' = All(TRUE)
  /\ UNCHANGED <<place, full, resets, latest, request, known, command, half, up, ghosts>>
HumanSends(t) ==
  /\ up /\ run[t] # "running"
  /\ run' = Set(run, t, "running") /\ runOn' = Set(runOn, t, account[t])
  /\ known' = Set(known, t, FALSE)
  /\ UNCHANGED <<place, world, background, queued, request, awake, command, half, up, ghosts>>
HumanQueues(t) ==
  /\ up /\ run[t] = "running" /\ queued[t] = None
  /\ queued' = Set(queued, t, account[t])
  /\ UNCHANGED <<place, world, run, runOn, background, request, worker, up, ghosts>>
HumanSwitches(t, a) ==
  /\ up /\ run[t] # "running" /\ a # account[t]
  /\ account' = Set(account, t, a) /\ backup' = Set(backup, t, Swap(t, a))
  /\ byHand' = Set(byHand, t, SwapHand(t, a))
  /\ moved' = Set(moved, t, "human") /\ request' = Forget(t, TRUE)
  /\ awake' = IF Has("DeafToSwitch") THEN awake ELSE Set(awake, t, TRUE)
  /\ asked' = IF request'[t] THEN asked ELSE Set(asked, t, None)
  /\ UNCHANGED <<world, latest, known, command, half, up, left, groundless, overruled, draggedBack, strayed>>

(* ---- the backup, set by the thread or by whoever manages the accounts ---- *)
StoresBackup(t, a, hand) ==
  /\ backup' = Set(backup, t, a) /\ byHand' = Set(byHand, t, hand)
  /\ awake' = IF Has("DeafToBackup") THEN awake ELSE Set(awake, t, TRUE)
  /\ UNCHANGED <<account, world, latest, request, known, command, half, up, moved, left, asked,
                 groundless, overruled, draggedBack>>
SetsBackup(t, a) == a # account[t] /\ a # Standing(t) /\ a \notin full /\ StoresBackup(t, a, TRUE)
(* A paid account outside the list takes a person. *)
Settable == IF Has("ToolSetsPaid") THEN Accounts ELSE Plans \cup listed
ToolSetsBackup(t) == \E a \in Settable :
  SetsBackup(t, a) /\ strayed' = (strayed \/ a \in Paid \ listed)
AgentSetsBackup(t) ==
  /\ up /\ run[t] = "running" /\ runOn[t] \notin full /\ ToolSetsBackup(t)
(* Allowed while the thread sleeps, works or stands on a full account. *)
ManagerSetsBackup(t) == up /\ ToolSetsBackup(t)
HumanSetsPaidBackup(t) == up /\ (\E a \in Paid : SetsBackup(t, a)) /\ UNCHANGED strayed
(* The worker names a backup for a thread whose stored one does not count, or clears that. *)
Covers(t) ==
  /\ up /\ MustCover(t) /\ UNCHANGED strayed
  /\ LET free == Picks(account[t]) IN
       IF free = {} THEN backup[t] # None /\ StoresBackup(t, None, FALSE)
       ELSE \E a \in free : StoresBackup(t, a, FALSE)
ManagerRescues(t) == ManagerSetsBackup(t) /\ ~Usable(Standing(t)) /\ account[t] \in full
AgentAsksToMove(t) ==
  /\ up /\ run[t] = "running" /\ runOn[t] \notin full /\ ~request[t] /\ Usable(Standing(t))
  /\ request' = Set(request, t, TRUE) /\ asked' = Set(asked, t, account[t])
  /\ UNCHANGED <<place, world, latest, worker, up, moved, left, groundless, overruled, draggedBack, strayed>>

(* ---- the server ---- *)
QueueStarts(t) ==
  /\ up /\ run[t] # "running" /\ queued[t] # None /\ queued[t] \notin full
  /\ run' = Set(run, t, "running") /\ runOn' = Set(runOn, t, queued[t])
  /\ account' = Set(account, t, queued[t]) /\ backup' = Set(backup, t, Swap(t, queued[t]))
  /\ byHand' = Set(byHand, t, SwapHand(t, queued[t]))
  /\ queued' = Set(queued, t, None) /\ known' = Set(known, t, FALSE)
  /\ draggedBack' = (draggedBack \/ (queued[t] = left[t] /\ queued[t] # account[t] /\ moved[t] = "failover"))
  /\ request' = Forget(t, queued[t] # account[t]) /\ left' = Set(left, t, None)
  /\ asked' = IF request'[t] THEN asked ELSE Set(asked, t, None)
  /\ UNCHANGED <<world, background, awake, command, half, up, moved, groundless, overruled, strayed>>

(* The own account works again: go on there. Otherwise only the backup counts. *)
Target(t) ==
  IF account[t] \notin full /\ ~Has("AlwaysMoves") THEN account[t]
  ELSE IF Usable(Standing(t)) THEN backup[t] ELSE None
(* The next backup: another one the server may name, or the old account if that is one. *)
Next1(t, to) ==
  IF to = account[t] THEN {backup[t]}
  ELSE IF Picks(to) = {} \/ Has("KeepsOldAsBackup") THEN {Unasked(account[t])} ELSE Picks(to)
Strays(t, to) == to # account[t] /\ ~byHand[t] /\ to \notin listed
Look(t) == /\ up /\ command[t] = None /\ ~half[t] /\ awake[t]
           /\ run[t] = "failed" /\ known[t] /\ runOn[t] = account[t]
           (* A stored backup that does not count is settled first, in the same look. *)
           /\ (Has("DecidesFirst") \/ ~MustCover(t))
           /\ ~(Has("WaitsForBackground") /\ background[t])
Decide(t) ==
  /\ Look(t)
  /\ IF Target(t) = None
     THEN /\ awake' = Set(awake, t, FALSE) /\ UNCHANGED <<command, groundless>>
     ELSE /\ \E n \in Next1(t, Target(t)) :
               command' = Set(command, t, [from |-> account[t], to |-> Target(t), next |-> n, asked |-> FALSE, strays |-> Strays(t, Target(t))])
          /\ groundless' = (groundless \/ (account[t] \notin full /\ Target(t) # account[t]))
          /\ UNCHANGED awake
  /\ UNCHANGED <<place, world, latest, request, known, half, up, moved, left, asked, overruled, draggedBack, strayed>>
DecideAsked(t) ==
  /\ up /\ command[t] = None /\ run[t] = "idle" /\ request[t] /\ (Has("DecidesFirst") \/ ~MustCover(t))
  /\ LET to == IF Usable(Standing(t)) THEN backup[t] ELSE account[t] IN
       \E n \in Next1(t, to) :
         command' = Set(command, t, [from |-> account[t], to |-> to, next |-> n, asked |-> TRUE, strays |-> Strays(t, to)])
  /\ UNCHANGED <<place, world, latest, request, known, awake, half, up, moved, left, asked,
                 groundless, overruled, draggedBack, strayed>>

(* The command compares under the thread's lock and is refused when the state moved on. *)
Current(t) == LET c == command[t] IN
  /\ account[t] = c.from
  /\ (c.to = account[t] \/ c.to = backup[t] \/ Has("IgnoresNewBackup"))
  /\ IF c.asked THEN (run[t] = "idle" /\ request[t])
     ELSE (run[t] = "failed" /\ runOn[t] = account[t])
Drop(t) ==
  /\ up /\ command[t] # None /\ ~Has("Blind") /\ ~Current(t)
  /\ command' = Set(command, t, None)
  /\ UNCHANGED <<place, world, latest, request, known, awake, half, up, ghosts>>
(* One transaction: account, next backup, waiting messages, and the run that continues. *)
Commit(t) ==
  /\ up /\ command[t] # None /\ run[t] # "running" /\ (Has("Blind") \/ Current(t))
  /\ LET c == command[t]
         moves == c.to # account[t] IN
     /\ overruled' = (overruled \/ (moved[t] = "human" /\ account[t] # c.from)
                                \/ (c.asked /\ asked[t] # account[t])
                                \/ (moves /\ c.to # backup[t]))
     /\ account' = Set(account, t, c.to)
     /\ backup' = IF moves THEN Set(backup, t, c.next) ELSE backup
     /\ byHand' = IF moves THEN Set(byHand, t, FALSE) ELSE byHand
     /\ strayed' = (strayed \/ (moves /\ c.strays))
     /\ moved' = IF moves THEN Set(moved, t, "failover") ELSE moved
     /\ queued' = IF moves /\ queued[t] = c.from /\ ~Has("QueueStays") THEN Set(queued, t, c.to) ELSE queued
     /\ left' = IF moves /\ queued'[t] # None THEN Set(left, t, c.from) ELSE left
     /\ background' = IF moves THEN Set(background, t, FALSE) ELSE background
     /\ IF Has("Split")
        THEN half' = Set(half, t, TRUE) /\ UNCHANGED <<run, runOn>>
        ELSE run' = Set(run, t, "running") /\ runOn' = Set(runOn, t, c.to) /\ UNCHANGED half
  /\ request' = Set(request, t, FALSE)
  /\ known' = Set(known, t, FALSE) /\ command' = Set(command, t, None)
  /\ asked' = Set(asked, t, None) /\ awake' = Set(awake, t, TRUE)
  /\ UNCHANGED <<world, up, groundless, draggedBack>>
Continue(t) ==
  /\ up /\ half[t] /\ run[t] # "running"
  /\ run' = Set(run, t, "running") /\ runOn' = Set(runOn, t, account[t]) /\ half' = Set(half, t, FALSE)
  /\ UNCHANGED <<place, world, background, queued, request, known, awake, command, up, ghosts>>

Next == \/ \E a \in Accounts : BecomesFull(a) \/ Reset(a) \/ EditsList(a)
        \/ Crash \/ Restart
        \/ \E t \in Threads :
             \/ RunFails(t) \/ RunEnds(t) \/ StartsBackground(t) \/ HumanSends(t) \/ HumanQueues(t)
             \/ AgentSetsBackup(t) \/ ManagerSetsBackup(t) \/ HumanSetsPaidBackup(t) \/ Covers(t) \/ AgentAsksToMove(t)
             \/ QueueStarts(t) \/ Decide(t) \/ DecideAsked(t) \/ Drop(t) \/ Commit(t) \/ Continue(t)
             \/ \E a \in Accounts : HumanSwitches(t, a)
Spec == Init /\ [][Next]_vars
LiveSpec == /\ Spec /\ WF_vars(Restart)
            /\ \A t \in Threads :
                 /\ SF_vars(Decide(t)) /\ SF_vars(DecideAsked(t)) /\ WF_vars(Drop(t))
                 /\ SF_vars(Commit(t)) /\ SF_vars(Continue(t)) /\ SF_vars(ManagerRescues(t))
                 /\ SF_vars(Covers(t))

(* ---- what must hold ---- *)
BackupIsAnother == \A t \in Threads : backup[t] # account[t]
NeverGroundless == ~groundless
NobodyOverruled == ~overruled
QueueNeverDragsBack == ~draggedBack
(* A failed thread has a next step as soon as its account or its backup is free. *)
NeverStranded == \A t \in Threads :
  (up /\ run[t] = "failed" /\ runOn[t] = account[t] /\ {account[t], Standing(t)} \cap Free # {}) =>
     (command[t] # None \/ ENABLED Commit(t) \/ ENABLED Decide(t) \/ ENABLED Covers(t))
(* A thread standing where failover put it is not left without its run. *)
NeverHalfDone == \A t \in Threads :
  (up /\ run[t] = "failed" /\ moved[t] = "failover" /\ runOn[t] # account[t]) => half[t]
(* With Prepared: both full while something is free never arises, except when all were full, *)
(* when a person picks a full account, or when an account fills up between Decide and Commit. *)
BothFull == \E t \in Threads : account[t] \in full /\ ~Usable(Standing(t)) /\ FreePlans # {}
NeverStuck == [][(BothFull' /\ ~BothFull) =>
  (FreePlans = {} \/ listed' # listed \/ \E t \in Threads : command[t] # None \/ (moved'[t] = "human" /\ account'[t] # account[t]))]_vars
(* A move off a full account does not keep that account as the backup while another is free. *)
(* Checked without resets: an account that frees up, or the old one filling up, between     *)
(* Decide and Commit is caught by the look the worker takes right after every move.         *)
MoveNamesUsableBackup == [][\A t \in Threads :
  (command[t] # None /\ command'[t] = None /\ account'[t] # account[t] /\ run[t] = "failed") =>
     (Usable(backup'[t]) \/ backup'[t] # account[t] \/ (FreePlans \cap listed) \ {account'[t]} = {})]_vars
(* A failed thread goes on while an account stays free, given somebody manages the backups. *)
FailedGoesOn == \A t \in Threads :
  (run[t] = "failed" /\ runOn[t] = account[t]) ~> (run[t] # "failed" \/ FreePlans = {} \/ runOn[t] # account[t])
(* No thread is moved to an account that is neither listed nor set by hand. *)
NeverStrays == ~strayed
(* What the server names on its own is listed, and a paid account only while no listed plan is free. *)
ServerNames(t) == backup'[t] # backup[t] /\ backup'[t] # None /\ ~byHand'[t]
ServerNamesListed == [][\A t \in Threads :
  /\ ServerNames(t) => (backup'[t] \in listed \/ (command[t] # None /\ backup'[t] = command[t].next))
  /\ (command[t] = None /\ command'[t] # None /\ command'[t].to # account[t]) =>
       command'[t].next \in listed \cup {None}]_vars
PaidComesLast == [][\A t \in Threads : (ServerNames(t) /\ command'[t] = command[t] /\ backup'[t] \in Paid) =>
  (ListedPlans \ full) \ {account'[t]} = {}]_vars
(* A backup set by hand stays until somebody sets another or the thread lands on it. *)
HandStays == [][\A t \in Threads : (byHand[t] /\ backup'[t] # backup[t]) =>
  (byHand'[t] \/ account'[t] = backup[t])]_vars
(* What the server gave outside the list goes away on its own. *)
StrayGoes == \A t \in Threads : (backup[t] # None /\ ~Counts(t)) ~> (backup[t] = None \/ Counts(t))
RequestAnswered == \A t \in Threads : (request[t] /\ run[t] = "idle") ~> (~request[t] \/ run[t] # "idle")
=============================================================================
