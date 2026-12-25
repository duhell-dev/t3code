----------------------------- MODULE HelperWaits -----------------------------
(* What the caller of a delegated task hears while every account of the task   *)
(* is full. The worker tells it once per wait, so it can plan around it; the   *)
(* result comes later all the same. A caller that blocks in its tool call      *)
(* hears it as that call's answer, any other one as a message, queued while    *)
(* it is busy. Waits are numbered by `n`.                                      *)
EXTENDS Naturals, Sequences
CONSTANTS Bugs, MaxWaits, MaxCrashes

VARIABLES
  child, n,   \* "works" | "waits" | "done"
  caller,     \* "blocked" in the call | "between": it ended, its answer is not read yet | "free"
  wake,       \* the task's result wakes the caller (stored)
  inbox,      \* messages the caller has not read: [kind, n]
  heard,      \* what it read, in order
  sent,       \* waits a message was sent for (stored, by the message's id)
  line,       \* waits the thread itself shows (stored); written after the message, whose id
              \* keeps it single, but before an answer, which nothing stored remembers
  owed,       \* the worker still has to tell the caller of this wait (memory)
  plan,       \* the worker read how to tell: "none" | "message" | "answer"
  mark,       \* the wait an ending call answers with (memory), 0 for none
  stale,      \* the task went on; a message still queued has to go
  finished,   \* the result is on its way or was read
  up, crashes

callerVars == <<caller, wake, inbox, heard>>
workerVars == <<owed, plan, mark, stale>>
vars == <<child, n, callerVars, sent, line, workerVars, finished, up, crashes>>
Has(bug) == bug \in Bugs
Wait(k) == [kind |-> "wait", n |-> k]
Result == [kind |-> "result", n |-> 0]
Notices(q) == SelectSeq(q, LAMBDA m : m.kind = "wait")

Init == /\ child = "works" /\ n = 0 /\ caller \in {"blocked", "free"} /\ wake = (caller = "free")
        /\ inbox = <<>> /\ heard = <<>> /\ sent = {} /\ line = {} /\ owed = FALSE /\ plan = "none"
        /\ mark = 0 /\ stale = FALSE /\ finished = FALSE /\ up = TRUE /\ crashes = 0

Refused == /\ up /\ child = "works" /\ n < MaxWaits /\ ~stale
           /\ child' = "waits" /\ n' = n + 1 /\ owed' = TRUE
           /\ UNCHANGED <<callerVars, sent, line, plan, mark, stale, finished, up, crashes>>
Look == /\ up /\ child = "waits" /\ owed /\ plan = "none"
        /\ plan' = IF caller = "blocked" /\ ~wake THEN "answer" ELSE "message"
        /\ UNCHANGED <<child, n, callerVars, sent, line, owed, mark, stale, finished, up, crashes>>
(* An answer stays owed until the call took it: it can end on its own meanwhile. Whoever tells *)
(* claims the wait first, so a call that just answered and a message exclude each other.      *)
Tell == /\ up /\ plan # "none" /\ child = "waits" /\ plan' = "none"
        /\ (plan = "answer" => n \in line \/ Has("AnswersFirst"))
        /\ IF ~owed /\ ~Has("NoClaim") THEN UNCHANGED <<mark, owed, inbox, sent>>
           ELSE IF plan = "answer"
           THEN /\ mark' = n /\ owed' = ~Has("TrustsTheCall")
                /\ UNCHANGED <<inbox, sent>>
           ELSE /\ mark' = 0 /\ owed' = FALSE
                /\ IF n \in sent /\ ~Has("NoFixedId") THEN UNCHANGED <<inbox, sent>>
                   ELSE inbox' = Append(inbox, Wait(n)) /\ sent' = sent \cup {n}
        /\ UNCHANGED <<child, n, caller, wake, heard, line, stale, finished, up, crashes>>
Shown == /\ up /\ child = "waits" /\ n \notin line /\ (~owed \/ mark = n \/ plan = "answer")
         /\ line' = line \cup {n}
         /\ UNCHANGED <<child, n, callerVars, sent, workerVars, finished, up, crashes>>

(* The blocking call ends with the mark, with the result, or at its own time limit. *)
Answer(taken) ==
  IF taken # 0 THEN heard' = Append(heard, Wait(taken)) /\ owed' = FALSE /\ mark' = 0
  ELSE UNCHANGED <<heard, owed, mark>>
CallAnswers == /\ up /\ caller = "blocked" /\ mark # 0 /\ caller' = "free" /\ wake' = ~Has("ForgetsWake")
               /\ Answer(mark)
               /\ UNCHANGED <<child, n, inbox, sent, line, plan, stale, finished, up, crashes>>
CallEnds == /\ up /\ caller = "blocked" /\ ~finished /\ caller' = "between" /\ wake' = TRUE
            /\ UNCHANGED <<child, n, inbox, heard, sent, line, workerVars, finished, up, crashes>>
LastRead == /\ up /\ caller = "between" /\ caller' = "free" /\ Answer(mark)
            /\ UNCHANGED <<child, n, wake, inbox, sent, line, plan, stale, finished, up, crashes>>

GoesOn == /\ up /\ child = "waits" /\ plan = "none" /\ child' = "works" /\ owed' = FALSE /\ mark' = 0
          /\ stale' = TRUE
          /\ UNCHANGED <<n, callerVars, sent, line, plan, finished, up, crashes>>
Withdraw == /\ up /\ stale /\ stale' = FALSE
            /\ inbox' = IF Has("LeavesNotice") THEN inbox
                        ELSE SelectSeq(inbox, LAMBDA m : m.kind # "wait")
            /\ UNCHANGED <<child, n, caller, wake, heard, sent, line, owed, plan, mark, finished, up, crashes>>
Done == /\ up /\ child = "works" /\ (~stale \/ Has("ResultFirst")) /\ child' = "done"
        /\ UNCHANGED <<n, callerVars, sent, line, workerVars, finished, up, crashes>>
Deliver == /\ up /\ child = "done" /\ ~finished /\ caller # "between"
           /\ IF caller = "blocked"
              THEN /\ heard' = Append(heard, Result) /\ caller' = "free" /\ finished' = TRUE
                   /\ UNCHANGED inbox
              ELSE /\ wake /\ inbox' = Append(inbox, Result) /\ finished' = TRUE
                   /\ UNCHANGED <<heard, caller>>
           /\ UNCHANGED <<child, n, wake, sent, line, workerVars, up, crashes>>
Reads == /\ up /\ caller = "free" /\ inbox # <<>>
         /\ heard' = Append(heard, Head(inbox)) /\ inbox' = Tail(inbox)
         /\ UNCHANGED <<child, n, caller, wake, sent, line, workerVars, finished, up, crashes>>

(* A restart cuts the call off and stores that the result wakes the caller. The worker finds *)
(* the waiting task again, and tells only what the thread does not show yet.                *)
Crash == /\ up /\ crashes < MaxCrashes /\ crashes' = crashes + 1 /\ up' = FALSE
         /\ owed' = FALSE /\ plan' = "none" /\ mark' = 0 /\ caller' = "free" /\ wake' = TRUE
         /\ UNCHANGED <<child, n, inbox, heard, sent, line, stale, finished>>
Restart == /\ ~up /\ up' = TRUE
           /\ owed' = (child = "waits" /\ (n \notin line \/ Has("AsksNoLine")))
           /\ stale' = (stale \/ (child = "works" /\ n > 0))
           /\ UNCHANGED <<child, n, callerVars, sent, line, plan, mark, finished, crashes>>

Next == Refused \/ Look \/ Tell \/ Shown \/ CallAnswers \/ CallEnds \/ LastRead \/ GoesOn
        \/ Withdraw \/ Done \/ Deliver \/ Reads \/ Crash \/ Restart
Spec == Init /\ [][Next]_vars /\ WF_vars(Look) /\ WF_vars(Tell) /\ WF_vars(Shown)
        /\ WF_vars(CallAnswers) /\ WF_vars(LastRead) /\ WF_vars(GoesOn) /\ WF_vars(Withdraw)
        /\ WF_vars(Done) /\ WF_vars(Deliver) /\ WF_vars(Reads) /\ WF_vars(Restart)

(* ---- what must hold ---- *)
Count(m) == Len(SelectSeq(heard \o inbox, LAMBDA x : x = m))
OncePerWait == \A k \in 1..MaxWaits : Count(Wait(k)) <= 1
OneResult == Count(Result) <= 1
(* Once the result is out, nothing about waiting is left to read. *)
NeverAfterResult ==
  /\ finished => Notices(inbox) = <<>>
  /\ \A i, j \in 1..Len(heard) : (heard[i] = Result /\ i < j) => heard[j].kind # "wait"
(* A wait of the past is no news: only the current one is ever read, and in order. *)
InOrder == \A i, j \in 1..Len(heard) :
             (i < j /\ heard[i].kind = "wait" /\ heard[j].kind = "wait") => heard[i].n < heard[j].n
ResultArrives == <>(Count(Result) = 1)
(* The caller learns of a wait unless the task goes on first, or a restart cut its call off *)
(* in the moment between the line and the answer: rather silent once than told twice.       *)
NobodyForgets ==
  (up /\ child = "waits" /\ ~owed /\ plan = "none" /\ (mark = 0 \/ caller = "free")) =>
    (Count(Wait(n)) = 1 \/ (crashes > 0 /\ n \in line))
=============================================================================
