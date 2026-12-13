------------------------------ MODULE Project ------------------------------
EXTENDS Naturals, TLC

\* Two independent DS windows share one project. A captured document can
\* stay in flight while subsequent edits accumulate in the journal.
CONSTANT MaxEdits
Windows == {1, 2}
Idle == 0
VARIABLES rev, known, edits, sent, saved, conflict, history, lost
vars == <<rev, known, edits, sent, saved, conflict, history, lost>>

Init ==
    /\ rev = 0
    /\ known = [w \in Windows |-> 0]
    /\ edits = known
    /\ saved = known
    /\ sent = known
    /\ conflict = [w \in Windows |-> FALSE]
    /\ history = {}
    /\ lost = FALSE

Edit(w) ==
    /\ edits[w] < MaxEdits
    /\ edits' = [edits EXCEPT ![w] = @ + 1]
    /\ UNCHANGED <<rev, known, sent, saved, conflict, history, lost>>

Capture(w) ==
    /\ sent[w] = Idle /\ ~conflict[w] /\ edits[w] > saved[w]
    /\ sent' = [sent EXCEPT ![w] = edits[w]]
    /\ UNCHANGED <<rev, known, edits, saved, conflict, history, lost>>

\* Under the service store lock, validate the expected revision and publish
\* once. The saved cursor acknowledges the snapshot, never a subsequent edit.
Commit(w) ==
    /\ sent[w] # Idle /\ known[w] = rev
    /\ rev' = rev + 1
    /\ known' = [known EXCEPT ![w] = @ + 1]
    /\ history' = history \cup {<<rev+1,w,sent[w]>>}
    /\ lost' = lost \/ known[w] # rev
    /\ saved' = [saved EXCEPT ![w] = sent[w]]
    /\ sent' = [sent EXCEPT ![w] = Idle]
    /\ UNCHANGED <<edits, conflict>>

Reject(w) ==
    /\ sent[w] # Idle /\ known[w] # rev
    /\ conflict' = [conflict EXCEPT ![w] = TRUE]
    /\ sent' = [sent EXCEPT ![w] = Idle]
    /\ UNCHANGED <<rev, known, edits, saved, history, lost>>

Step(w) == Capture(w) \/ Commit(w) \/ Reject(w)
Next == \E w \in Windows : Edit(w) \/ Step(w)
Spec == Init /\ [][Next]_vars /\ (\A w \in Windows : WF_vars(Step(w)))

Journal ==
    /\ ~lost
    /\ \A w \in Windows :
         /\ saved[w] <= edits[w] /\ known[w] <= rev
         /\ sent[w] # Idle => (saved[w] < sent[w] /\ sent[w] <= edits[w])
         /\ conflict[w] => (saved[w] < edits[w] /\ known[w] < rev)
         /\ saved[w] > 0 => <<known[w],w,saved[w]>> \in history
    /\ \A r \in 1..rev :
          \E w \in Windows, e \in 1..MaxEdits : <<r,w,e>> \in history
Settled == <>[](\A w \in Windows : edits[w] = saved[w] \/ conflict[w])
=============================================================================
