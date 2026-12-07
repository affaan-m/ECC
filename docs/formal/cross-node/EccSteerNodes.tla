------------------------- MODULE EccSteerNodes -------------------------
EXTENDS Naturals, FiniteSets, TLC
(*
  Bounded admission-safety extension of STR-01 EccSteer. A sampled write
  request represents an arbitrary delayed node-to-hub message. Copies may
  arrive repeatedly, disappear, or be overtaken by a new request. Decision
  and the safety observation are atomic at the hub. All incident pairs of
  the writer are checked, including when both pairs are in RA.
*)
CONSTANT Agents, Nodes, Owner, MaxNodeEpoch, MaxPairEpoch,
         CheckNode, CheckPair, Fence

Ownership == [a \in Agents |-> IF a = CHOOSE x \in Agents : TRUE
                              THEN CHOOSE n \in Nodes : TRUE
                              ELSE CHOOSE n \in Nodes : n # CHOOSE m \in Nodes : TRUE]
Pairs == {p \in SUBSET Agents :
  Cardinality(p) = 2 /\ Cardinality({Owner[a] : a \in p}) = 2}
Incident(a) == {p \in Pairs : a \in p}
Touches(n,p) == \E a \in p : Owner[a] = n
NoMsg == {}
NoWinner == "CLEAR"
Traffic == "TA"

VARIABLES incarnation, stage, epoch, winner, packet, observation
VARIABLES localNode, issued, seen, delayed, accepted
rxVars == <<localNode, issued, seen, delayed, accepted>>
vars == <<incarnation, stage, epoch, winner, packet, observation>>

Init ==
  /\ localNode = 0 /\ issued = 0 /\ seen = 0 /\ delayed = {} /\ accepted = "NONE"
  /\ incarnation = [n \in Nodes |-> 0]
  /\ stage = [n \in Nodes |-> "DOWN"]
  /\ epoch = [p \in Pairs |-> 0]
  /\ winner = [p \in Pairs |-> NoWinner]
  /\ packet = NoMsg
  /\ observation = "NONE"

Ready(n) == stage[n] = "PUBLISHED"
Live(p) == \A a \in p : Ready(Owner[a])
Withdraw(n) == [p \in Pairs |-> IF Touches(n,p) THEN NoWinner ELSE winner[p]]

WithdrawEpoch(n) == [p \in Pairs |->
  IF Touches(n,p) /\ winner[p] # NoWinner THEN epoch[p] + 1 ELSE epoch[p]]
WithinBound(v) == \A p \in Pairs : v[p] <= MaxPairEpoch

Register(n) ==
  /\ incarnation[n] < MaxNodeEpoch
  /\ incarnation' = [incarnation EXCEPT ![n] = @ + 1]
  /\ stage' = [stage EXCEPT ![n] = "REGISTERED"]
  /\ winner' = Withdraw(n)
  /\ epoch' = WithdrawEpoch(n) /\ WithinBound(epoch')
  /\ UNCHANGED <<packet, observation>>

Publish(n) ==
  /\ stage[n] = "REGISTERED"
  /\ stage' = [stage EXCEPT ![n] = "PUBLISHED"]
  /\ UNCHANGED <<incarnation, epoch, winner, packet, observation>>

Crash(n) ==
  /\ stage[n] \in {"REGISTERED", "PUBLISHED"}
  /\ stage' = [stage EXCEPT ![n] = "DOWN"]
  /\ winner' = Withdraw(n)
  /\ epoch' = WithdrawEpoch(n) /\ WithinBound(epoch')
  /\ UNCHANGED <<incarnation, packet, observation>>

Heartbeat(n) ==
  /\ stage[n] = "DOWN" /\ incarnation[n] > 0
  /\ stage' = [stage EXCEPT ![n] = "NEEDS_REGISTRATION"]
  /\ UNCHANGED <<incarnation, epoch, winner, packet, observation>>

RestartHub ==
  /\ stage' = [n \in Nodes |-> "DOWN"]
  /\ winner' = [p \in Pairs |-> NoWinner]
  /\ UNCHANGED <<incarnation, epoch, packet, observation>>

(* Traffic advisory and clearance have the same write fence. Sample only
   changes to a pair, picking a fresh right of way as EccSteer.RaiseRA does. *)
Reclassify(p,w) ==
  /\ Live(p) /\ w # winner[p] /\ epoch[p] < MaxPairEpoch
  /\ epoch' = [epoch EXCEPT ![p] = @ + 1]
  /\ winner' = [winner EXCEPT ![p] = w]
  /\ UNCHANGED <<incarnation, stage, packet, observation>>

Request(a) == [agent |-> a, nodeEpoch |-> incarnation[Owner[a]],
               versions |-> [p \in Incident(a) |-> epoch[p]]]

Queue(a) ==
  /\ Ready(Owner[a])
  /\ packet' = {Request(a)}
  /\ UNCHANGED <<incarnation, stage, epoch, winner, observation>>
Lose ==
  /\ packet # NoMsg
  /\ packet' = NoMsg
  /\ UNCHANGED <<incarnation, stage, epoch, winner, observation>>

Decide(m) ==
  LET a == m.agent
      n == Owner[a]
      freshNode == m.nodeEpoch = incarnation[n]
      freshPairs == \A p \in Incident(a) : m.versions[p] = epoch[p]
      yields == \E p \in Incident(a) : winner[p] \notin {NoWinner,Traffic,a}
      holds == \E p \in Incident(a) : winner[p] = a
      admit == Ready(n) /\ (CheckNode => freshNode) /\
               (CheckPair => freshPairs) /\ (Fence => ~yields)
  IN /\ observation' = IF ~admit THEN "REFUSED"
                       ELSE CASE ~Ready(n) -> "DOWN_WRITE"
                              [] ~freshNode -> "OLD_NODE"
                              [] ~freshPairs -> "OLD_PAIR"
                              [] yields -> "YIELDER"
                              [] holds -> "HOLDER"
                              [] OTHER -> "FREE"
     /\ UNCHANGED <<incarnation, stage, epoch, winner, packet>>

HubStep ==
  \/ \E n \in Nodes : Register(n) \/ Crash(n) \/ Publish(n) \/ Heartbeat(n)
  \/ RestartHub
  \/ \E p \in Pairs : \E w \in p \cup {NoWinner,Traffic} : Reclassify(p,w)
  \/ \E a \in Agents : Queue(a) \/ (Ready(Owner[a]) /\ Decide(Request(a)))
  \/ Lose \/ \E m \in packet : Decide(m)

Next == HubStep /\ UNCHANGED rxVars

FreshNode == observation # "OLD_NODE"
FreshPair == observation # "OLD_PAIR"
YielderOff == observation # "YIELDER"
PublishedOnly == observation # "DOWN_WRITE"
HolderUnreachable == observation # "HOLDER"

(*
  Receiver projection. One stream is sufficient for the two local guards,
  indexed independently by pair and target. The network retains an arbitrary
  earlier snapshot and may overtake it with the latest one (immediate receive).
  seen is the last epoch actually delivered to this incarnation.
*)

RxInit ==
  /\ incarnation = 0 /\ stage = 0 /\ epoch = 0 /\ winner = 0 /\ packet = {} /\ observation = "NONE"
  /\ localNode = 1 /\ issued = 0 /\ seen = 0
  /\ delayed = {} /\ accepted = "NONE"

CurrentPacket == [n |-> localNode, e |-> issued]
RxRejoin ==
  /\ localNode < MaxNodeEpoch /\ localNode' = localNode + 1
  /\ seen' = 0 /\ UNCHANGED <<issued, delayed, accepted>>
RxIssue ==
  /\ issued < MaxPairEpoch /\ issued' = issued + 1
  /\ UNCHANGED <<localNode, seen, delayed, accepted>>
RxQueue ==
  /\ issued > 0 /\ delayed' = {CurrentPacket}
  /\ UNCHANGED <<localNode, issued, seen, accepted>>
RxLose ==
  /\ delayed' = {} /\ UNCHANGED <<localNode, issued, seen, accepted>>
RxDeliver(m) ==
  LET apply == (CheckNode => m.n = localNode) /\ (CheckPair => m.e > seen)
  IN /\ seen' = IF apply THEN m.e ELSE seen
     /\ accepted' = IF ~apply THEN "IGNORED"
                    ELSE IF localNode # m.n THEN "OLD_NODE"
                    ELSE IF m.e < seen THEN "OLD_PAIR"
                    ELSE IF m.e = seen THEN "DUPLICATE"
                    ELSE "NEW"
     /\ UNCHANGED <<issued, delayed, localNode>>
ReceiverStep ==
  \/ RxIssue \/ RxRejoin \/ RxQueue \/ RxLose
  \/ issued > 0 /\ RxDeliver(CurrentPacket)
  \/ \E m \in delayed : RxDeliver(m)
RxNext == ReceiverStep /\ UNCHANGED vars
RxFreshNode == accepted # "OLD_NODE"
RxOrdered == accepted # "OLD_PAIR"
RxOnce == accepted # "DUPLICATE"
=============================================================================
