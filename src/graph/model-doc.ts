// The graph model in words, for the agent's system prompt and the query console's help.

export const GRAPH_MODEL = `Graph model (labels, key properties, relationships):
- (:Service {id, name, windowStart, windowOpens, windowH})-[:TRANSSHIPS_TO {boxesPerCall}]->(:Service): the planned transshipment matrix.
- (:VesselVisit {id like 'AE1-W2', vessel, week, scheduledArrival, scheduledDeparture, plannedArrival, cutoff, state: planned|anchorage|approaching|berthed|departing|gone, arrivedAt, berthedAt, departedAt, delayH (known once arrived), overdueH (before arrival: hours late so far), anchorageReason, plannedDischarge, plannedLoad, dischargeDone, loadDone, rolled, berth})-[:OF_SERVICE]->(:Service); -[:AT_BERTH]->(:Berth {id: 'B1'..})
- (:Equipment) with a second label :QC, :Truck or :RTG {id like 'QC01', 'T07', 'RTG03', kind, state: idle|driving|working|waiting|broken|refuel|handover, reason, waitingFor, since, fuel, movesPerHour (last 15 min), order, box, block, idleAlarm, lastCompletion}. These are a snapshot of now.
- (:QC)-[:AT_BERTH]->(:Berth), (:Truck)-[:WORKS_FOR]->(:QC), (:RTG)-[:ASSIGNED_TO]->(:YardBlock {id like 'BA1', row, bays, capacity})
- (:Container {id like 'TCLU0001234', origin, destination, loc: vessel|qc|truck|yard|loaded, bay})-[:ARRIVED_ON]->(:VesselVisit), -[:DEPARTS_ON]->(:VesselVisit), -[:ROLLED_FROM {at}]->(:VesselVisit), -[:IN_BLOCK]->(:YardBlock)
- (:WorkOrder {id: 'WD…' discharge or 'WL…' load, kind, created, started, completed, durationS, overdue, alarmed, rolled, rolledAt})-[:MOVES]->(:Container), -[:FOR_VISIT]->(:VesselVisit), -[:PLANNED_ON]->(:QC), -[:AT_BLOCK]->(:YardBlock)
- (:WorkOrder)-[:LEG {seq, step: qc_discharge|truck_to_yard|rtg_stack|rtg_pick|truck_to_quay|qc_load, start, end, durationS, block}]->(:Equipment): one per finished step, in order of seq. Discharge is QC → truck → RTG, load is RTG → truck → QC.
- (:Equipment)-[:WAITED_FOR {start, end, durationS, reason, shift, block}]->(:Equipment | :VesselVisit | :Cause {id: reason}): a finished wait of 30 s or more, and what it waited for. A truck waiting for a VesselVisit waits for boxes that vessel has not yet discharged.
- (:Equipment)-[:WAITING_FOR {since, reason}]->(...): waiting right now. (:Equipment)-[:WORKING_ON]->(:WorkOrder): busy with it right now.
- (:Equipment)-[:HAD]->(:Stoppage {id, kind: breakdown|refuel|handover, start, end, durationS, shift, ongoing}) with a second label :Breakdown, :Refuel or :Handover.
- (:Alarm {id, kind: equipment_idle|order_overdue, at, time, shift, target, summary, block, rootId, chainLength})-[:RAISED_ON]->(:Equipment | :WorkOrder); -[:CHAIN {pos, state, reason, since}]->(:Equipment | :VesselVisit) for each step of the "waiting for" chain found when it fired (pos 1 = the alarmed machine); -[:ROOT {state, reason}]->(the last step).
- (:Clock {id: 'sim', t, shift, time, seed, blocksPerRtg}): the current time.`;
