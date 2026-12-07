import { useEffect, useMemo, useRef, useState } from 'react'
import { saveProblemLogToSupabase } from './problemLogService'



import './App.css'







const API_URL = 'https://script.google.com/macros/s/AKfycbytKhGwfoCHzLFVdijWZS2E8ZvGUx2ZnpFpfgPBYFBeNVggoBV13sgjL8TLfVBC1_VSwA/exec'


type Role = 'Supervisor' | 'Planner' | 'Manager'

type ProblemStatus = 'Pending' | 'In Progress' | 'Resolved'



type Entry = { recordId?: string; date: string; shift: string; employeeName?: string; machine: string; machineNumber?: string; product: string; target: number; production?: string; partNumber?: string; batchQty?: number; actual: number; good: number; rejected: number; reason: string; remarks: string; shortfallReason?: string; rejectionReason?: string }



type Machine = { id: string; name: string; type: string; status: 'Active' | 'Maintenance' | 'Inactive'; remarks: string; displayName?: string; machineNumber?: string; serialNumber?: string; manufacturingDate?: string }



type MachineTarget = { id: string; date: string; machineId: string; quantity: number; unit?: string; assignedSupervisor?: string }


type ProblemLogEntry = {
  productionDate: string;
  machineName: string;
  shift: string;
  problemType: 'Shortfall' | 'Rejection';
  shortfallReason: string;
  status: ProblemStatus;
};

type OrderRecord = {
  'Order ID': string; 'Order Date': string; 'Customer Name': string;
  'Product Name': string; 'Part Number': string; 'Order Quantity': string;
  'Material Specification': string; 'Delivery Date': string;
  Priority: string; 'Order Status': string; Remarks: string;
};
const PROCESS_SEQUENCE_MAP: Record<string, number> = {
  'Turning': 1,
  'Gear Hobbing': 2,
  'Gear Shaping': 3,
  'Heat Treatment': 4,
  'Grinding': 5,
  'Quality Inspection': 6,
  'Packing': 7,
};

// Phase 3 planning defaults (seconds per piece). These are editable estimates,
// not measured factory standards. Supervisor can override each process-machine pair.
const PHASE3_PROCESS_DEFAULTS: Array<{ processName: string; sequence: number; defaultCycleSeconds: string }> = [
  { processName: 'Turning', sequence: 1, defaultCycleSeconds: '60' },
  { processName: 'Gear Hobbing', sequence: 2, defaultCycleSeconds: '75' },
  { processName: 'Gear Shaping', sequence: 3, defaultCycleSeconds: '90' },
  { processName: 'Heat Treatment', sequence: 4, defaultCycleSeconds: '120' },
  { processName: 'Grinding', sequence: 5, defaultCycleSeconds: '80' },
  { processName: 'Quality Inspection', sequence: 6, defaultCycleSeconds: '30' },
  { processName: 'Packing', sequence: 7, defaultCycleSeconds: '20' },
];
const phase3CycleDefaultsStorageKey = 'production-monitoring-phase3-cycle-defaults-v1';

type ProcessJourneyRecord = {
  Journey_ID: string;
  Order_ID: string;
  Batch_ID?: string;
  Process_Sequence: number;
  Process_Name: string;
  Machine_ID: string;
  Planned_Qty: number;
  Received_Qty: number;
  Completed_Qty: number;
  Pending_Qty: number;
  Process_Status: string;
  Planned_Date?: string;
  Plan_Date?: string;
  Created_Date?: string;
};

type OrderFormState = {
  orderDate: string; customerName: string; productName: string; partNumber: string;
  orderQuantity: string; materialSpecification: string; deliveryDate: string;
  priority: string; remarks: string;
};
function formatDateForSheet(value: string): string {
  const match = value.match(/^(\\d{4})-(\\d{2})-(\\d{2})$/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : value;
}
function displayOrderDate(value: string): string {
  const raw = String(value ?? '').trim();
  const iso = raw.match(/^(\\d{4})-(\\d{2})-(\\d{2})$/);
  if (iso) return `${iso[3]}-${iso[2]}-${iso[1]}`;
  const dmy = raw.match(/^(\\d{1,2})[/-](\\d{1,2})[/-](\\d{4})$/);
  if (dmy) return `${dmy[1].padStart(2, '0')}-${dmy[2].padStart(2, '0')}-${dmy[3]}`;
  return raw || '—';
}
async function fetchBackendOrders(): Promise<OrderRecord[]> {
  const response = await fetch(`${API_URL}?action=orders`, { method: 'GET', redirect: 'follow' });
  const result = await response.json();
  if (!response.ok || result.success !== true || !Array.isArray(result.orders)) {
    throw new Error(result.error || 'Unable to load orders');
  }
  return result.orders as OrderRecord[];
}

async function fetchBackendProcessJourney(): Promise<ProcessJourneyRecord[]> {
  const response = await fetch(`${SUPERVISOR_API_URL}?action=processJourney`, { method: 'GET', redirect: 'follow', cache: 'no-store' });
  const result = await response.json();
  if (!response.ok || result.success !== true || !Array.isArray(result.journeys)) {
    throw new Error(result.error || result.message || 'Unable to load production plans');
  }
  return (result.journeys as Record<string, unknown>[]).map((row) => {
    // Never assign today's date to legacy records with no date field.
    // Doing so makes every historical plan appear in today's dashboard.
    const plannedDate = row.Planned_Date ?? row.Plan_Date ?? row.Planning_Date ?? row.plannedDate ?? row.Created_Date ?? row.Created_At ?? row.Date ?? row.date ?? '';
    return {
      ...row,
      Planned_Date: normalizeSheetDate(plannedDate),
      Journey_ID: String(row.Journey_ID ?? row.Process_Journey_ID ?? row.ID ?? ''),
      Order_ID: String(row.Order_ID ?? row.OrderId ?? row['Order ID'] ?? ''),
      Batch_ID: String(row.Batch_ID ?? row.BatchId ?? ''),
      Process_Sequence: Number(row.Process_Sequence ?? row.Sequence ?? 0),
      Process_Name: String(row.Process_Name ?? row.Process ?? ''),
      Machine_ID: String(row.Machine_ID ?? row.MachineId ?? row.Machine ?? ''),
      Planned_Qty: Number(row.Planned_Qty ?? row.Planned_Quantity ?? row.Planned ?? 0) || 0,
      Completed_Qty: Number(row.Completed_Qty ?? row.Completed_Quantity ?? row.Completed ?? 0) || 0,
      Pending_Qty: Number(row.Pending_Qty ?? row.Pending_Quantity ?? row.Pending ?? 0) || 0,
      Process_Status: String(row.Process_Status ?? row.Status ?? ''),
    } as ProcessJourneyRecord;
  });
}

async function fetchBackendEntries(): Promise<Entry[]> {
  // Manager must read the SAME tracking records displayed in Supervisor's saved-entry table.
  const url = `${SUPERVISOR_API_URL}?action=supervisorEntries&_=${Date.now()}`;
  const response = await fetch(url, { method: 'GET', redirect: 'follow', cache: 'no-store' });
  const responseText = await response.text();
  let result: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(responseText);
    if (!parsed || typeof parsed !== 'object') throw new Error('Invalid response');
    result = parsed as Record<string, unknown>;
  } catch {
    throw new Error(`GET ${url} returned HTTP ${response.status}: ${responseText.trim() || 'unreadable response'}`);
  }
  if (!response.ok || result.success !== true || !Array.isArray(result.entries)) {
    const backendError = result.error ?? result.message;
    const detail = typeof backendError === 'string' && backendError.trim() ? `: ${backendError}` : '';
    throw new Error(`GET ${url} failed with HTTP ${response.status}${detail}`);
  }
  return (result.entries as Record<string, unknown>[]).map((row) => {
    const actual = Number(row.Actual_Qty ?? row.Actual_Quantity ?? row.Actual ?? 0) || 0; 
    const rejected = Number(row.Rejected_Qty ?? row.Rejected_Quantity ?? row.Rejected ?? 0) || 0;
    const target = Number(row.Target_Qty ?? row.Target_Quantity ?? row.Target ?? 0) || 0;
    const goodRaw = row.Good_Qty ?? row.Good_Quantity ?? row.Good;
    const good = goodRaw === undefined || goodRaw === null || String(goodRaw).trim() === '' ? Math.max(0, actual - rejected) : (Number(goodRaw) || 0);
    const remarks = String(row.Remarks ?? row.Remark ?? '');
    const rejectionReason = String(row.Rejection_Reason ?? row.RejectionReason ?? row.Rejection_Reason_Text ?? '');
    return {
      recordId: String(row.Tracking_ID ?? row.Record_ID ?? row.ID ?? '').trim() || undefined,
      date: normalizeSheetDate(row.Production_Date ?? row.ProductionDate ?? row.Date),
      shift: String(row.Shift ?? '').trim(),
      machine: String(row.Machine_ID ?? row.MachineId ?? row.Machine ?? '').trim(),
      product: String(row.Part_Number ?? row.Product_Part ?? row.Product ?? '').trim(),
      target, actual, good, rejected,
      reason: String(row.Reason ?? rejectionReason ?? remarks),
      remarks,
      shortfallReason: String(row.Shortfall_Reason ?? row.ShortfallReason ?? row.Shortfall_Reason_Text ?? ''),
      rejectionReason: rejected > 0 ? rejectionReason : '',
    };
  });
}



async function fetchSupervisorEntriesForManager(machineMaster: Machine[]): Promise<Entry[]> {
  const url = `${SUPERVISOR_API_URL}?action=supervisorEntries&_=${Date.now()}`;
  const response = await fetch(url, { method: 'GET', redirect: 'follow', cache: 'no-store' });
  const responseText = await response.text();
  let result: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(responseText);
    if (!parsed || typeof parsed !== 'object') throw new Error('Invalid response');
    result = parsed as Record<string, unknown>;
  } catch {
    throw new Error(`Supervisor entries request returned HTTP ${response.status}: ${responseText.trim() || 'unreadable response'}`);
  }
  if (!response.ok || result.success !== true || !Array.isArray(result.entries)) {
    throw new Error(String(result.error ?? result.message ?? `Supervisor entries request failed (HTTP ${response.status}).`));
  }
  return (result.entries as Record<string, unknown>[]).map((row) => {
    const machineRaw = String(row.Machine_ID ?? row.MachineId ?? row.Machine ?? row.Machine_Name ?? row.MachineName ?? '').trim();
    const machineMatch = machineMaster.find((m) => m.id === machineRaw || m.name.toLowerCase() === machineRaw.toLowerCase() || (m.displayName || '').toLowerCase() === machineRaw.toLowerCase());
    const actual = Number(row.Actual_Qty ?? row.Actual_Quantity ?? row.Actual ?? 0) || 0;
    const rejected = Number(row.Rejected_Qty ?? row.Rejected_Quantity ?? row.Rejected ?? 0) || 0;
    const target = Number(row.Batch_Qty ?? row.Batch_Quantity ?? row.Target_Qty ?? row.Target_Quantity ?? row.Target ?? 0) || 0;
    const goodValue = row.Good_Qty ?? row.Good_Quantity ?? row.Good;
    const good = goodValue === undefined || goodValue === null || String(goodValue).trim() === '' ? Math.max(0, actual - rejected) : (Number(goodValue) || 0);
    return {
      recordId: String(row.Tracking_ID ?? row.Record_ID ?? row.ID ?? row.Created_At ?? '').trim() || undefined,
      date: normalizeSheetDate(row.Production_Date ?? row.ProductionDate ?? row.Date),
      shift: String(row.Shift ?? '').trim(),
      employeeName: String(row.Employee_Name ?? row.EmployeeName ?? row.Employee ?? row.Operator_Name ?? row.Operator ?? '').trim(),
      // Keep the machine identifier for existing filters; render its friendly name in the table.
      machine: machineMatch?.id ?? machineRaw,
      machineNumber: String(row.Machine_Number ?? row.MachineNumber ?? row['Machine Number'] ?? row.Machine_No ?? row.Production ?? row.machineNumber ?? machineMatch?.machineNumber ?? '').trim(),
      product: String(row.Part_Number ?? row['Part Number'] ?? row.Product_Part ?? row.Product ?? machineMatch?.serialNumber ?? '').trim(),
      partNumber: String(row.Part_Number ?? row['Part Number'] ?? row.Product_Part ?? row.Product ?? machineMatch?.serialNumber ?? '').trim(),
      target, actual, good, rejected,
      reason: String(row.Reason ?? row.Rejection_Reason ?? row.Remarks ?? ''),
      remarks: String(row.Remarks ?? row.Remark ?? ''),
      shortfallReason: String(row.Shortfall_Reason ?? row.ShortfallReason ?? ''),
      rejectionReason: String(row.Rejection_Reason ?? row.RejectionReason ?? ''),
    };
  });
}

const demoAccounts = [{ role: 'Supervisor' as const, email: 'supervisor@kg.com', password: '1234' }, { role: 'Planner' as const, email: 'planner@kg.com', password: '1234' }, { role: 'Manager' as const, email: 'manager@kg.com', password: '1234' }]

const DEMO_ROLE_STORAGE_KEY = 'kg_demo_role';

function getSavedDemoRole(): Role | null {
  const savedRole = localStorage.getItem(DEMO_ROLE_STORAGE_KEY);

  if (savedRole === 'Supervisor' || savedRole === 'Planner' || savedRole === 'Manager') {
    return savedRole;
  }

  return null;
}



// Fixed, code-backed dashboard samples for 10–19 November 2026. These remain
// available on every deployment and are selected directly by the dashboard date.
// 20 November intentionally continues to use the existing backend records.
const dateWiseDemoEntries: Entry[] = [
  ['2026-11-10', 1, 840, 792, 780, 12], ['2026-11-10', 2, 760, 718, 706, 12], ['2026-11-10', 3, 680, 651, 642, 9],
  ['2026-11-11', 1, 840, 806, 794, 12], ['2026-11-11', 2, 760, 731, 720, 11], ['2026-11-11', 3, 680, 663, 654, 9],
  ['2026-11-12', 1, 840, 774, 761, 13], ['2026-11-12', 2, 760, 702, 691, 11], ['2026-11-12', 3, 680, 640, 631, 9],
  ['2026-11-13', 1, 840, 821, 808, 13], ['2026-11-13', 2, 760, 744, 731, 13], ['2026-11-13', 3, 680, 667, 658, 9],
  ['2026-11-14', 1, 840, 803, 790, 13], ['2026-11-14', 2, 760, 716, 705, 11], ['2026-11-14', 3, 680, 659, 649, 10],
  ['2026-11-15', 1, 840, 786, 773, 13], ['2026-11-15', 2, 760, 738, 727, 11], ['2026-11-15', 3, 680, 628, 619, 9],
  ['2026-11-16', 1, 840, 829, 816, 13], ['2026-11-16', 2, 760, 751, 739, 12], ['2026-11-16', 3, 680, 671, 662, 9],
  ['2026-11-17', 1, 840, 817, 804, 13], ['2026-11-17', 2, 760, 709, 698, 11], ['2026-11-17', 3, 680, 646, 637, 9],
  ['2026-11-18', 1, 840, 798, 785, 13], ['2026-11-18', 2, 760, 729, 718, 11], ['2026-11-18', 3, 680, 660, 650, 10],
  ['2026-11-19', 1, 840, 832, 819, 13], ['2026-11-19', 2, 760, 747, 735, 12], ['2026-11-19', 3, 680, 674, 665, 9],
].map(([date, machineNumber, target, actual, good, rejected]) => ({
  date: String(date), shift: 'Morning', machine: `MCH-00${machineNumber}`,
  product: 'Gear Assembly', target: Number(target), actual: Number(actual),
  good: Number(good), rejected: Number(rejected), reason: '', remarks: '',
  shortfallReason: 'Planned maintenance and setup',
  rejectionReason: 'Dimensional variation',
}));

// Fixed planning totals requested for the Manager dashboard. Report rows below
// are derived deterministically from these values, so their sums always match.
const dateWisePlanningTotals: Record<string, { planned: number; completed: number; orders: number }> = {
  '2026-11-11': { planned: 32, completed: 25, orders: 3 },
  '2026-11-12': { planned: 35, completed: 28, orders: 4 },
  '2026-11-13': { planned: 28, completed: 20, orders: 3 },
  '2026-11-14': { planned: 40, completed: 31, orders: 4 },
  '2026-11-15': { planned: 30, completed: 24, orders: 3 },
  '2026-11-16': { planned: 42, completed: 34, orders: 4 },
  '2026-11-17': { planned: 36, completed: 27, orders: 3 },
  '2026-11-18': { planned: 38, completed: 30, orders: 4 },
  '2026-11-19': { planned: 45, completed: 35, orders: 4 },
  '2026-11-20': { planned: 48, completed: 37, orders: 4 },
};

const managerDemoProcesses = ['Turning', 'Gear Hobbing', 'Grinding', 'Heat Treatment'];
const dateWisePlanningRows: Record<string, ProcessJourneyRecord[]> = Object.fromEntries(
  Object.entries(dateWisePlanningTotals).map(([date, totals], dateIndex) => {
    const basePlanned = Math.floor(totals.planned / totals.orders);
    const plannedRemainder = totals.planned % totals.orders;
    const plannedByOrder = Array.from({ length: totals.orders }, (_, index) => basePlanned + (index < plannedRemainder ? 1 : 0));
    let completedRemaining = totals.completed;
    const rows = plannedByOrder.map((planned, index) => {
      const completed = Math.min(planned, completedRemaining);
      completedRemaining -= completed;
      const pending = planned - completed;
      return {
        Journey_ID: `DEMO-PLAN-${date}-${index + 1}`,
        Order_ID: `DEMO-${date.slice(-2)}-ORD-${index + 1}`,
        Process_Name: managerDemoProcesses[(dateIndex + index) % managerDemoProcesses.length],
        Machine_ID: `MCH-00${((dateIndex + index) % 7) + 1}`,
        Planned_Qty: planned,
        Completed_Qty: completed,
        Pending_Qty: pending,
        Planned_Date: date,
        Process_Status: pending === 0 ? 'Completed' : completed > 0 ? 'In Progress' : 'Pending',
      } as ProcessJourneyRecord;
    });
    return [date, rows];
  })
);


const initialEntries: Entry[] = []



const entriesStorageKey = 'kinetic-gears-production-entries'

const machinesStorageKey = 'kinetic-gears-machines'



const targetsStorageKey = 'kinetic-gears-machine-targets'



const demoSeededStorageKey = 'kinetic-gears-demo-seed-v1'



const demoMachines: Machine[] = [



  { id: 'MCH-001', name: 'CNC Turning Machine 01', type: 'CNC Turning', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-002', name: 'CNC Turning Machine 02', type: 'CNC Turning', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-003', name: 'CNC Gear Hobbing Machine 01', type: 'Gear Hobbing', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-004', name: 'CNC Gear Hobbing Machine 02', type: 'Gear Hobbing', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-005', name: 'Gear Shaping Machine 01', type: 'Gear Shaping', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-006', name: 'Gear Grinding Machine 01', type: 'Gear Grinding', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-007', name: 'VMC Machine 01', type: 'Machining', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-008', name: 'Drilling Machine 01', type: 'Drilling', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-009', name: 'Induction Hardening Machine 01', type: 'Heat Treatment', status: 'Active', remarks: 'Demo sample machine' },



  { id: 'MCH-010', name: 'Gear Inspection Station 01', type: 'Quality Inspection', status: 'Active', remarks: 'Demo sample machine' },



]



const demoDailyTargets = [250, 220, 180, 180, 200, 150, 160, 300, 240, 400]

async function fetchBackendProblems(): Promise<ProblemLogEntry[]> {
  const response = await fetch(`${API_URL}?action=problemLog`, {
    method: 'GET',
    redirect: 'follow',
  });

  const result = await response.json();

  if (!response.ok || result.success !== true || !Array.isArray(result.problems)) {
    throw new Error(result.error || 'Unable to load Problem Log');
  }

  return result.problems;
}





function todayDate() {



  const now = new Date()



  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`



}



function normalizeSheetDate(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s.*)?$/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) return `${parsed.getFullYear()}-${String(parsed.getMonth()+1).padStart(2,'0')}-${String(parsed.getDate()).padStart(2,'0')}`;
  return raw;
}









function loadStored<T>(key: string): T[] {



  try {



    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? 'null')



    return Array.isArray(value) ? value as T[] : []



  } catch { return [] }



}



async function fetchBackendMachines(): Promise<Machine[]> {

  const response = await fetch(`${SUPERVISOR_API_URL}?action=machines&_=${Date.now()}`, { method: 'GET', redirect: 'follow', cache: 'no-store' })

  const responseBody = await response.text()

  let result: Record<string, unknown>

  try {

    const parsed: unknown = JSON.parse(responseBody)

    if (!parsed || typeof parsed !== 'object') throw new Error('Invalid response')

    result = parsed as Record<string, unknown>

  } catch {

    throw new Error(responseBody.trim() || `Server returned HTTP ${response.status} without an error message.`)

  }

  if (!response.ok || result.success !== true || !Array.isArray(result.machines)) {

    const backendError = result.error ?? result.errorMessage ?? result.message

    throw new Error(typeof backendError === 'string' && backendError.trim() ? backendError : `Server returned HTTP ${response.status} with an invalid machine list.`)

  }



  const records: Machine[] = result.machines.map((row: Record<string, unknown>) => {

    const statusValue = String(row.Status ?? row.Active_Status ?? 'Inactive').trim()

    const status: Machine['status'] = statusValue === 'Active' || statusValue === 'Maintenance' ? statusValue : 'Inactive'

    const machineNumber = String(row.Machine_Number ?? '').trim()

    return { id: String(row.Machine_ID ?? machineNumber).trim(), name: String(row.Machine_Name ?? '').trim(), type: String(row.Machine_Type ?? row.Department ?? '').trim(), status, remarks: String(row.Remarks ?? '').trim(), displayName: String(row.Display_Name ?? '').trim(), machineNumber, serialNumber: String(row.Part_Number ?? row.Machine_Part_Number ?? row.Machine_Serial_Number ?? '').trim(), manufacturingDate: String(row.Manufacturing_Date ?? '').trim() }

  }).filter((machine: Machine) => machine.id && machine.name)



  return records.filter((machine, index) => records.findIndex((record) => record.id.toLowerCase() === machine.id.toLowerCase()) === index)

}







function seedDemoData() {



  try {



    if (window.localStorage.getItem(demoSeededStorageKey) === 'true') return



    const machines = loadStored<Machine>(machinesStorageKey)



    const targets = loadStored<MachineTarget>(targetsStorageKey)



    const seededMachines = [...machines, ...demoMachines.filter((sample) => !machines.some((machine) => machine.id.toLowerCase() === sample.id.toLowerCase()))]



    const date = todayDate()



    const seededTargets = [...targets, ...demoMachines.flatMap((machine, index) => targets.some((target) => target.machineId === machine.id && target.date === date) ? [] : [{ id: `demo-${machine.id}-${date}`, date, machineId: machine.id, quantity: demoDailyTargets[index], unit: 'Nos' }])]



    window.localStorage.setItem(machinesStorageKey, JSON.stringify(seededMachines))



    window.localStorage.setItem(targetsStorageKey, JSON.stringify(seededTargets))



    window.localStorage.setItem(demoSeededStorageKey, 'true')



  } catch {



    // Continue with the records available in memory if browser storage is unavailable.



  }



}







seedDemoData()







function loadEntries(): Entry[] {



  try {



    const savedEntries = window.localStorage.getItem(entriesStorageKey)



    if (!savedEntries) return initialEntries



    const parsedEntries: unknown = JSON.parse(savedEntries)



    return Array.isArray(parsedEntries) ? parsedEntries as Entry[] : initialEntries



  } catch {



    return initialEntries



  }



}



const icon = (name: string) => {



  const common = { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true as const }



  const paths: Record<string, React.ReactNode> = {



    mail: <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></>, lock: <><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><path d="M12 14v3"/></>, arrow: <><path d="M5 12h14M13 6l6 6-6 6"/></>, grid: <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>, factory: <><path d="M3 21V9l6 3V8l6 4V5h6v16Z"/><path d="M7 17h2m3 0h2m3 0h2"/></>, check: <><path d="m5 12 4 4L19 6"/></>, chart: <><path d="M3 3v18h18M8 16v-4m5 4V7m5 9v-7"/></>, logout: <><path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"/></>, calendar: <><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/></>, gear: <><path d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z"/><path d="m19.4 15 .1.1 1.2.9-1.3 2.3-1.4-.6a8 8 0 0 1-1.5.9l-.2 1.5h-2.7l-.2-1.5a8 8 0 0 1-1.5-.9l-1.4.6-1.3-2.3 1.2-.9a7 7 0 0 1 0-1.8l-1.2-.9 1.3-2.3 1.4.6a8 8 0 0 1 1.5-.9l.2-1.5h2.7l.2 1.5a8 8 0 0 1 1.5.9l1.4-.6 1.3 2.3-1.2.9a7 7 0 0 1 0 1.8Z"/></>, eye: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></>, eyeoff: <><path d="m3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8"/><path d="M9.9 5.2A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3 3.8M6.2 6.2C3.5 8 2 12 2 12s3.5 7 10 7c1.3 0 2.5-.3 3.5-.7"/></>, production: <><path d="M4 19V9l5 3V8l5 4V5h6v14Z"/><path d="M8 16h.01M12 16h.01M16 16h.01"/></>, quality: <><path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z"/><path d="m9 12 2 2 4-4"/></>, performance: <><path d="M3 17l6-6 4 4 8-9"/><path d="M15 6h6v6"/></> }



  return <svg {...common}>{paths[name] ?? paths.gear}</svg>



}







// Supervisor workspace: standalone production entry (fresh Supervisor backend).
const SUPERVISOR_API_URL = 'https://script.google.com/macros/s/AKfycbytKhGwfoCHzLFVdijWZS2E8ZvGUx2ZnpFpfgPBYFBeNVggoBV13sgjL8TLfVBC1_VSwA/exec';

function SupervisorHomeProductionTracking({ supervisorEmail, onSummaryCounts }: { supervisorEmail: string; onSummaryCounts: (counts: { productionEntries: number; openProblems: number }) => void }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [activeMachines, setActiveMachines] = useState<Machine[]>([]);
  const [savedRecords, setSavedRecords] = useState<Record<string, unknown>[]>([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [form, setForm] = useState({
    productionDate: todayDate(), shift: 'Morning', employeeName: '', machine: '', machineSearch: '', production: '',
    partNumber: '', batchQty: '', actualQty: '', rejectedQty: '0',
    shortfallReason: '', rejectionReason: '',
  });

  const loadEntries = async () => {
    setLoading(true);
    setError('');
    try {
      if (SUPERVISOR_API_URL.startsWith('PASTE_')) throw new Error('Fresh Supervisor Apps Script URL is not configured yet.');
      const response = await fetch(`${SUPERVISOR_API_URL}?action=supervisorEntries&_=${Date.now()}`, { method: 'GET', redirect: 'follow', cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || result.success !== true || !Array.isArray(result.entries)) throw new Error(result.error || result.message || `Entries fetch failed (HTTP ${response.status}).`);
      setSavedRecords(result.entries);
      onSummaryCounts({ productionEntries: result.entries.length, openProblems: result.entries.filter((row: Record<string, unknown>) => Number(row.Shortfall_Qty || 0) > 0 || Number(row.Rejected_Qty || 0) > 0).length });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load Supervisor entries.');
    } finally { setLoading(false); }
  };

  useEffect(() => {
    void loadEntries();
    // Machine list is still read from the existing backend until Machine Master is addressed in a later step.
    fetchBackendMachines().then(rows => setActiveMachines(rows.filter(machine => machine.status === 'Active'))).catch(() => setActiveMachines([]));
  }, [supervisorEmail]);

  // Keep the Supervisor Machine dropdown unique by the exact label shown to the user.
  // This is intentionally scoped to this screen; the shared backend machine list is unchanged.
  const uniqueActiveMachines = useMemo(() => {
    const seenLabels = new Set<string>();
    return activeMachines.filter(machine => {
      const label = `${machine.name} - ${machine.displayName || machine.machineNumber}`.trim().toLowerCase();
      if (seenLabels.has(label)) return false;
      seenLabels.add(label);
      return true;
    });
  }, [activeMachines]);

  const actual = Number(form.actualQty || 0);
  const rejected = Number(form.rejectedQty || 0);
  const good = Math.max(0, actual - rejected);
  const shortfall = Math.max(0, Number(form.batchQty || 0) - actual);

  const saveEntry = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(''); setMessage('');
    if (!form.productionDate || !form.shift || !form.employeeName.trim() || !form.machine || !form.production.trim() || !form.partNumber.trim() || !form.batchQty.trim()) {
      setError('Please complete all required fields.'); return;
    }
    if (!Number.isFinite(Number(form.batchQty)) || Number(form.batchQty) <= 0) { setError('Batch Quantity must be greater than zero.'); return; }
    if (!Number.isFinite(actual) || actual < 0 || !Number.isFinite(rejected) || rejected < 0 || rejected > actual) { setError('Please enter valid Actual and Rejected quantities.'); return; }
    if (shortfall > 0 && !form.shortfallReason) { setError('Select a Shortfall Reason.'); return; }
    if (rejected > 0 && !form.rejectionReason) { setError('Select a Rejection Reason.'); return; }
    if (SUPERVISOR_API_URL.startsWith('PASTE_')) { setError('Fresh Supervisor Apps Script URL is not configured.'); return; }

    setSaving(true);
    try {
      const payload = {
        action: 'saveSupervisorEntry',
        Production_Date: form.productionDate, Shift: form.shift, Employee_Name: form.employeeName.trim(), Machine: form.machine,
        Production: form.production.trim(), Part_Number: form.partNumber.trim(),
        Batch_Qty: Number(form.batchQty), Actual_Qty: actual, Rejected_Qty: rejected,
        Good_Qty: good, Shortfall_Qty: shortfall,
        Shortfall_Reason: shortfall > 0 ? form.shortfallReason : '',
        Rejection_Reason: rejected > 0 ? form.rejectionReason : '',
      };
      const response = await fetch(SUPERVISOR_API_URL, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload) });
      const result = await response.json();
      if (!response.ok || result.success !== true) throw new Error(result.error || result.message || `Save failed (HTTP ${response.status}).`);
      setMessage('Production entry saved successfully.');
      setForm(current => ({ ...current, employeeName: '', machine: '', machineSearch: '', production: '', partNumber: '', batchQty: '', actualQty: '', rejectedQty: '0', shortfallReason: '', rejectionReason: '' }));
      await loadEntries();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to save production entry.');
    } finally { setSaving(false); }
  };

  const latestRecords = [...savedRecords].sort((a, b) => String(b.Created_At || '').localeCompare(String(a.Created_At || '')));
  const visibleRecords = latestRecords.filter(row => normalizeSheetDate(String(row.Production_Date || '')) === todayDate());


  return (
    <section className="surface records-surface" id="entry">
      <div className="section-heading">
        <div><span className="section-index">01</span><div><h2>Production Entry</h2><p>Record daily production and quality quantities.</p></div></div>
        <span className="section-index" style={{ padding: '10px 14px' }}>PRODUCTION ENTRY</span>
      </div>
      {error && <p className="form-message" role="alert">{error}</p>}
      {message && <p className="form-message">{message}</p>}
      <form className="entry-form" onSubmit={saveEntry}>
        <div className="form-grid">
          <Field label="Production Date"><input type="date" value={form.productionDate} onChange={e => setForm({ ...form, productionDate: e.target.value })} required /></Field>
          <Field label="Shift"><select value={form.shift} onChange={e => setForm({ ...form, shift: e.target.value })}><option>Morning</option><option>Evening</option></select></Field>
          <Field label="Employee Name"><input list="employee-name-suggestions" value={form.employeeName} onChange={e => setForm({ ...form, employeeName: e.target.value })} placeholder="Enter employee name" required /><datalist id="employee-name-suggestions">{Array.from(new Set(savedRecords.map(row => String(row.Employee_Name || row.EmployeeName || '').trim()).filter(Boolean))).map(name => <option key={name} value={name} />)}</datalist></Field>
          <Field label="Machine"><input list="machine-name-options" value={form.machineSearch} placeholder="Search or select machine" required onChange={e => { const value = e.target.value; const normalized = value.trim().toLowerCase(); const match = uniqueActiveMachines.find(m => m.name.toLowerCase() === normalized || (m.displayName || '').toLowerCase() === normalized || `${m.name} - ${m.displayName || m.machineNumber}`.toLowerCase() === normalized); setForm(current => ({ ...current, machineSearch: value, machine: match?.id || '', production: match?.machineNumber || '', partNumber: match?.serialNumber || '' })); }} /><datalist id="machine-name-options">{uniqueActiveMachines.map(machine => <option key={machine.id} value={`${machine.name} - ${machine.displayName || machine.machineNumber}`} />)}</datalist></Field>
          <Field label="Machine Number"><input value={form.production} onChange={e => setForm({ ...form, production: e.target.value })} placeholder="Auto-filled from machine" required /></Field>
          <Field label="Part Number"><input value={form.partNumber} onChange={e => setForm({ ...form, partNumber: e.target.value })} placeholder="Auto-filled from machine" required /></Field>
          <Field label="Batch Quantity"><input type="number" min="1" step="1" value={form.batchQty} onChange={e => setForm({ ...form, batchQty: e.target.value })} placeholder="Enter batch quantity" required /></Field>
          <Field label="Actual Quantity"><input type="number" min="0" step="1" value={form.actualQty} onChange={e => setForm({ ...form, actualQty: e.target.value })} required /></Field>
          <Field label="Rejected Quantity"><input type="number" min="0" step="1" value={form.rejectedQty} onChange={e => setForm({ ...form, rejectedQty: e.target.value })} required /></Field>
          <Field label="Good Quantity"><input type="number" value={good} readOnly /></Field>
        </div>
        {form.actualQty !== '' && shortfall > 0 && <fieldset style={{ border: '1px solid #d7e2f2', borderRadius: 12, padding: '16px 20px', margin: '20px 0' }}>
          <legend style={{ padding: '0 8px', fontWeight: 600 }}>Shortfall Details</legend>
          <div className="form-grid"><Field label="Shortfall Quantity"><input value={shortfall} readOnly /></Field><Field label="Shortfall Reason"><select value={form.shortfallReason} onChange={e => setForm({ ...form, shortfallReason: e.target.value })} required><option value="">Select reason</option><option>Manpower Shortage</option><option>Machine Breakdown</option><option>Material Shortage</option><option>Setup / Changeover</option><option>Power Failure</option><option>Other</option></select></Field></div>
        </fieldset>}
        {rejected > 0 && <fieldset style={{ border: '1px solid #d7e2f2', borderRadius: 12, padding: '16px 20px', margin: '20px 0' }}>
          <legend style={{ padding: '0 8px', fontWeight: 600 }}>Rejection Details</legend>
          <div className="form-grid"><Field label="Rejected Quantity"><input value={rejected} readOnly /></Field><Field label="Rejection Reason"><select value={form.rejectionReason} onChange={e => setForm({ ...form, rejectionReason: e.target.value })} required><option value="">Select reason</option><option>Material Defect</option><option>Dimension Issue</option><option>Machining Defect</option><option>Surface / Finish Defect</option><option>Operator Error</option><option>Other</option></select></Field></div>
        </fieldset>}
        <div className="form-actions"><span>{error}</span><button className="primary-button save-button" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Submit Production Entry'}</button></div>
      </form>
      <section className="records-surface" id="records" style={{ marginTop: 20 }}>
        <div className="section-heading"><div><span className="section-index">02</span><div><h2>Today's Production Entries</h2><p>{visibleRecords.length} saved entries</p></div></div><button type="button" className="text-button" onClick={() => void loadEntries()}>Refresh</button></div>
        {loading ? <div className="empty-state">Loading entries…</div> : visibleRecords.length === 0 ? <div className="empty-state">No production entries saved for today.</div> : <div className="table-wrap"><table><thead><tr><th>Production Date</th><th>Shift</th><th>Employee Name</th><th>Machine</th><th>Machine Number</th><th>Part Number</th><th>Batch Quantity</th><th>Actual</th><th>Good</th><th>Rejected</th><th>Shortfall</th><th>Shortfall Reason</th><th>Rejection Reason</th></tr></thead><tbody>{visibleRecords.map((record, index) => { const machineValue = String(record.Machine || ''); const machine = activeMachines.find(m => [m.id, m.name, m.displayName, m.machineNumber].some(value => String(value || '').trim().toLowerCase() === machineValue.trim().toLowerCase())); const machineNumberValue = String(record.Machine_Number || record.MachineNumber || record['Machine Number'] || record.Machine_No || record.Production || machine?.machineNumber || ''); return <tr key={String(record.Created_At || index)}><td>{new Date(String(record.Production_Date) + 'T00:00:00').toLocaleDateString('en-IN')}</td><td><span className="shift-pill">{String(record.Shift || '')}</span></td><td>{String(record.Employee_Name || record.EmployeeName || '')}</td><td><b>{machine?.name || machineValue}</b></td><td>{machineNumberValue}</td><td>{String(record.Part_Number || '')}</td><td>{Number(record.Batch_Qty || 0)}</td><td>{Number(record.Actual_Qty || 0)}</td><td className="good-cell">{Number(record.Good_Qty || 0)}</td><td className={Number(record.Rejected_Qty || 0) > 0 ? 'reject-cell' : ''}>{Number(record.Rejected_Qty || 0)}</td><td>{Number(record.Shortfall_Qty || 0) || '—'}</td><td>{String(record.Shortfall_Reason || '') || '—'}</td><td>{String(record.Rejection_Reason || '') || '—'}</td></tr>})}</tbody></table></div>}
      </section>
    </section>
  );
}

type SupervisorHomeJourney = { journeyId: string; orderId: string; partNumber: string; machineId: string; processName: string; sequence: number; plannedQty: number; completedQty: number; pendingQty: number; status: string; assignedSupervisorEmail: string; };

type CapacityProcessInput = {
  journeyId: string;
  sequence: number;
  processName: string;
  includedInOrder: boolean;
  machineId: string;
  cycleTimeSeconds: string;
  machineCount: string;
};

type CapacityPlanRecord = {
  id: string;
  orderId: string;
  productName: string;
  partNumber: string;
  orderQuantity: number;
  deliveryDate: string;
  shiftCount: number;
  hoursPerShift: number;
  breakMinutesPerShift: number;
  workingDays: number;
  availableWorkingDays: number;
  efficiencyPct: number;
  batchSize: number;
  batchCount: number;
  processes: Array<{
    journeyId: string; sequence: number; processName: string; machineId: string;
    cycleTimeSeconds: number; machineCount: number; requiredMachineMinutes: number;
    dailyCapacity: number; availableMinutesPerMachine: number; idleMinutesPerMachine: number;
    machinesRequired: number; requiredDailyQty: number; requiredShiftQty: number;
    totalMachineHours: number; availableMachineHours: number; utilizationPct: number; idleHours: number; machineFeasible: boolean;
  }>;
  bottleneckProcess: string;
  dailyCapacity: number;
  estimatedDays: number;
  requiredByDate: boolean;
  status: 'Pending Approval' | 'Approved' | 'Rejected';
  supervisorEmail: string;
  submittedAt: string;
  managerComment: string;
};

const phase3StorageKey = 'production-monitoring-phase3-capacity-plans-v1';
const temporaryFrontendPlansKey = 'production-monitoring-demo-process-plans-until-demo-v1';
// One-time cleanup for the old large demo planning entries only. Other app data
// (orders, machines, targets, production records, problems, and backend/Sheets) is untouched.
const demoPlanningCleanupKey = 'production-monitoring-demo-planning-cleanup-v2';
function cleanOldDemoPlanningDataOnce() {
  try {
    if (window.localStorage.getItem(demoPlanningCleanupKey) === 'done') return;
    window.localStorage.removeItem(temporaryFrontendPlansKey);
    window.localStorage.setItem(demoPlanningCleanupKey, 'done');
  } catch (error) {
    console.warn('Could not clean old demo planning data:', error);
  }
}
cleanOldDemoPlanningDataOnce();

function loadCapacityPlans(): CapacityPlanRecord[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(phase3StorageKey) || '[]');
    return Array.isArray(parsed) ? parsed as CapacityPlanRecord[] : [];
  } catch { return []; }
}

function Phase3CapacityWorkspace({
// @ts-ignore -- retained to preserve existing project structure; currently unused.
  role, email, orders,
}: {
  role: Role; email: string; orders: OrderRecord[];
}) {
  const [plans, setPlans] = useState<CapacityPlanRecord[]>(loadCapacityPlans);
  const [planFilterDate, setPlanFilterDate] = useState(() => {
    const today = new Date();
    const year = today.getFullYear();
    const month = String(today.getMonth() + 1).padStart(2, '0');
    const day = String(today.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  });
  const [planFilterStatus, setPlanFilterStatus] = useState('All');
  const [phase3Machines, setPhase3Machines] = useState<Machine[]>([]);
  const [cycleDefaults, setCycleDefaults] = useState<Record<string, string>>(() => {
    try {
      const parsed = JSON.parse(window.localStorage.getItem(phase3CycleDefaultsStorageKey) || '{}');
      return parsed && typeof parsed === 'object' ? parsed as Record<string, string> : {};
    } catch { return {}; }
  });
  const [routeLoading, setRouteLoading] = useState(false);
  const [batchQuantity, setBatchQuantity] = useState('10000');
  const [planningDuration, setPlanningDuration] = useState('5');
  const [shiftCount, setShiftCount] = useState('2');
  const [hoursPerShift, setHoursPerShift] = useState('12');
  const [breakMinutesPerShift, setBreakMinutesPerShift] = useState('60');
  // Factory calendar confirmed for Phase 3: Monday to Saturday; Sunday is off.
  const workingDays = '6';
  const [efficiencyPct, setEfficiencyPct] = useState('85');
  // Editable planning assumption; change this to match the factory's transfer batch.
// @ts-ignore -- retained to preserve existing project structure; currently unused.
  const [batchSize, setBatchSize] = useState('1000');
  const [processInputs, setProcessInputs] = useState<CapacityProcessInput[]>([]);
  const [phase3MachineSearchValues, setPhase3MachineSearchValues] = useState<Record<string, string>>({});
  const [reviewComments, setReviewComments] = useState<Record<string, string>>({});
  const [, setMessage] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // Phase 3-only normalizer: tolerate Apps Script header variations.
  const normalizePhase3Route = (payload: unknown): SupervisorHomeJourney[] => {
    const root = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const source = Array.isArray(root.journeys) ? root.journeys
      : Array.isArray(root.records) ? root.records
      : Array.isArray(root.data) ? root.data : [];
    const read = (row: Record<string, unknown>, aliases: string[]) => {
      const entries = Object.entries(row);
      for (const alias of aliases) {
        const found = entries.find(([key]) => key.replace(/[^a-z0-9]/gi, '').toLowerCase() === alias.replace(/[^a-z0-9]/gi, '').toLowerCase());
        if (found && found[1] !== null && found[1] !== undefined && String(found[1]).trim() !== '') return found[1];
      }
      return '';
    };
    return source.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object').map((row, index) => {
      const orderId = String(read(row, ['Order_ID', 'Order ID', 'Order_Id', 'order_id', 'orderId'])).trim();
      const processName = String(read(row, ['Process_Name', 'Process Name', 'processName'])).trim();
      const machineId = String(read(row, ['Machine_ID', 'Machine ID', 'Machine_Id', 'machine_id', 'machineId'])).trim();
      const sequence = Number(read(row, ['Process_Sequence', 'Process Sequence', 'sequence']) || 1);
      const journeyId = String(read(row, ['Machine_Process_Journey_ID', 'Journey_ID', 'Process_Journey_ID', 'journeyId'])).trim()
        || `P3-${orderId}-${sequence}-${processName}-${machineId}-${index}`;
      return {
        journeyId, orderId,
        partNumber: String(read(row, ['Part_Number', 'Part Number', 'partNumber'])),
        machineId, processName, sequence: Number.isFinite(sequence) ? sequence : 1,
        plannedQty: Number(read(row, ['Planned_Qty', 'Planned Qty', 'plannedQty']) || 0),
        completedQty: Number(read(row, ['Completed_Qty', 'Completed Qty', 'completedQty']) || 0),
        pendingQty: Number(read(row, ['Pending_Qty', 'Pending Qty', 'pendingQty']) || 0),
        status: String(read(row, ['Process_Status', 'Process Status', 'status']) || 'Planned'),
        assignedSupervisorEmail: String(read(row, ['Assigned_Supervisor_Email', 'Assigned Supervisor Email', 'assignedSupervisorEmail'])).trim().toLowerCase(),
      };
    }).filter(row => row.orderId && row.processName);
  };

  const refreshPhase3Route = async () => {
    setRouteLoading(true);
    setError('');
    try {
      // Read the same active Machine Master list used by Production Planning.
      const machineRows = await fetchBackendMachines();
      setPhase3Machines(machineRows.filter(machine => machine.status === 'Active'));
      const response = await fetch(`${API_URL}?action=machineProcessJourney`, { method: 'GET', redirect: 'follow' });
      const body = await response.text();
      let result: Record<string, unknown>;
      try { result = JSON.parse(body) as Record<string, unknown>; }
      catch { throw new Error('Production Planning API returned an unreadable response.'); }
      if (!response.ok || result.success === false) throw new Error(String(result.message || result.error || 'Unable to load Production Planning route.'));
      normalizePhase3Route(result); // Validate response shape; process sequence is fixed in Phase 3.
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Unable to load production process routes.');
    } finally { setRouteLoading(false); }
  };

  useEffect(() => {
    try { window.localStorage.setItem(phase3StorageKey, JSON.stringify(plans)); }
    catch { setError('Unable to save Phase 3 records in this browser.'); }
  }, [plans]);

  // Phase 3 records are loaded from the backend (Supabase via Apps Script).
  // Local storage remains a browser cache only; it is not the source of truth.
  useEffect(() => {
    let cancelled = false;
    const loadSavedCapacityPlans = async () => {
      try {
        const response = await fetch(`${API_URL}?action=getCapacityPlans`, { method: 'GET', redirect: 'follow' });
        const raw = await response.text();
        let result: Record<string, unknown>;
        try { result = JSON.parse(raw) as Record<string, unknown>; }
        catch { throw new Error(`Capacity plans returned an unreadable response: ${raw.trim() || `HTTP ${response.status}`}`); }
        if (!response.ok || result.success !== true) {
          throw new Error(String(result.error || result.message || 'Unable to load saved capacity plans.'));
        }
        const rows = Array.isArray(result.plans) ? result.plans as Array<Record<string, unknown>> : [];
        const loaded: CapacityPlanRecord[] = rows.map(row => ({
          id: String(row.id || row.submittedAt || ''),
          orderId: String(row.orderId || ''),
          productName: 'Batch Plan',
          partNumber: '',
          orderQuantity: Number(row.orderQuantity || row.batchQuantity || 0),
          deliveryDate: String(row.deliveryDate || ''),
          shiftCount: Number(row.shiftCount || row.shiftsPerDay || 0),
          hoursPerShift: Number(row.hoursPerShift || 0),
          breakMinutesPerShift: Number(row.breakMinutesPerShift || 0),
          workingDays: Number(row.workingDays || 0),
          availableWorkingDays: Number(row.planningDurationDays || 0),
          efficiencyPct: Number(row.efficiencyPct || row.expectedEfficiencyPct || 0),
          batchSize: Number(row.batchSize || 0),
          batchCount: Number(row.batchCount || 0),
          processes: Array.isArray(row.processes) ? row.processes as CapacityPlanRecord['processes'] : [],
          bottleneckProcess: String(row.bottleneckProcess || ''),
          dailyCapacity: Number(row.dailyCapacity || 0),
          estimatedDays: Number(row.estimatedDays || 0),
          requiredByDate: row.requiredByDate === true,
          status: (String(row.status || 'Pending Approval') === 'Pending' ? 'Pending Approval' : String(row.status || 'Pending Approval')) as CapacityPlanRecord['status'],
          supervisorEmail: String(row.supervisorEmail || ''),
          submittedAt: String(row.submittedAt || row.id || ''),
          managerComment: String(row.managerComment || ''),
        }));
        if (!cancelled) setPlans(loaded);
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : 'Unable to load saved capacity plans.');
      }
    };
    void loadSavedCapacityPlans();
    return () => { cancelled = true; };
  }, []);

  // Phase 3 keeps the process sequence fixed. Machine choices are loaded
  // dynamically from the active Machine Master list used by Production Planning.
  useEffect(() => { void refreshPhase3Route(); }, []);

  useEffect(() => {
    setProcessInputs(PHASE3_PROCESS_DEFAULTS.map(item => ({
      journeyId: `P3-BATCH-${item.sequence}`,
      sequence: item.sequence,
      processName: item.processName,
      includedInOrder: false,
      machineId: '',
      cycleTimeSeconds: '',
      machineCount: '1',
    })));
  }, []);

  useEffect(() => {
    try { window.localStorage.setItem(phase3CycleDefaultsStorageKey, JSON.stringify(cycleDefaults)); }
    catch { setError('Unable to save Phase 3 cycle-time defaults in this browser.'); }
  }, [cycleDefaults]);

  const getCycleKey = (processName: string, machineId: string) =>
    `${processName.trim().toLowerCase()}::${machineId.trim().toLowerCase()}`;

  const updateProcessMachine = (index: number, machineId: string) => {
    const row = processInputs[index];
    if (!row) return;
    const key = getCycleKey(row.processName, machineId);
    const processDefault = PHASE3_PROCESS_DEFAULTS.find(item => item.processName === row.processName)?.defaultCycleSeconds || '60';
    const cycleTimeSeconds = machineId ? (cycleDefaults[key] || processDefault) : '';
    setProcessInputs(current => current.map((item, i) => i === index
      ? { ...item, machineId, cycleTimeSeconds, machineCount: machineId ? '1' : '0', includedInOrder: Boolean(machineId) }
      : item));
  };

  const addProcessRow = () => {
    setProcessInputs(current => {
      const nextSequence = current.reduce((max, item) => Math.max(max, item.sequence), 0) + 1;
      return [...current, {
        journeyId: `P3-ADDED-${Date.now()}-${nextSequence}`,
        sequence: nextSequence,
        processName: '',
        includedInOrder: false,
        machineId: '',
        cycleTimeSeconds: '',
        machineCount: '1',
      }];
    });
  };

  const updateProcessName = (index: number, processName: string) => {
    const row = processInputs[index];
    if (!row) return;
    const key = getCycleKey(processName, row.machineId);
    const processDefault = PHASE3_PROCESS_DEFAULTS.find(item => item.processName === processName)?.defaultCycleSeconds || '60';
    const cycleTimeSeconds = row.machineId ? (cycleDefaults[key] || processDefault) : '';
    setProcessInputs(current => current.map((item, i) => i === index
      ? { ...item, processName, cycleTimeSeconds, includedInOrder: Boolean(item.machineId && processName) }
      : item));
  };

  const updateProcessCycleTime = (index: number, value: string) => {
    const row = processInputs[index];
    if (!row) return;
    setProcessInputs(current => current.map((item, i) => i === index ? { ...item, cycleTimeSeconds: value } : item));
    if (row.machineId) setCycleDefaults(current => ({ ...current, [getCycleKey(row.processName, row.machineId)]: value }));
  };

  const calculations = useMemo(() => {
    const shifts = Number(shiftCount), hours = Number(hoursPerShift), days = Number(workingDays);
    const durationDays = Number(planningDuration);
    const breakMinutes = Number(breakMinutesPerShift);
    const efficiency = Number(efficiencyPct), transferBatchSize = Number(batchSize);
    const quantity = Number(batchQuantity);
    if (!processInputs.length ||
        ![shifts, hours, days, durationDays, breakMinutes, efficiency, transferBatchSize, quantity].every(Number.isFinite) ||
        shifts <= 0 || hours <= 0 || days <= 0 || durationDays <= 0 || !Number.isInteger(durationDays) ||
        quantity <= 0 || !Number.isInteger(quantity) || breakMinutes < 0 || breakMinutes >= hours * 60 ||
        efficiency <= 0 || efficiency > 100 || !Number.isInteger(transferBatchSize) || transferBatchSize <= 0) return null;

    const availableWorkingDays = durationDays;
    const planningDays = durationDays;
    const requiredDailyQty = Math.ceil(quantity / planningDays);
    const requiredShiftQty = Math.ceil(requiredDailyQty / shifts);

    const netMinutesPerShift = hours * 60 - breakMinutes;
    const dailyAvailableMinutesPerMachine = shifts * netMinutesPerShift * efficiency / 100;
    const includedInputs = processInputs.filter(input => input.includedInOrder);
    if (!includedInputs.length) return null;
    const rows = includedInputs.map(input => {
      const cycle = Number(input.cycleTimeSeconds), count = Number(input.machineCount);
      if (!input.processName.trim() || !input.machineId.trim() || !Number.isFinite(cycle) || cycle <= 0 ||
          !Number.isInteger(count) || count <= 0) return null;
      // Step 1: net production time after breaks and expected efficiency.
      // Step 2: size the machine pool against the required DAILY output.
      const requiredMachineMinutes = quantity * cycle / 60;
      const availableMinutesPerMachine = dailyAvailableMinutesPerMachine * planningDays;
      const perMachineDailyCapacity = dailyAvailableMinutesPerMachine / (cycle / 60);
      const dailyCapacity = Math.floor(perMachineDailyCapacity * count);
      const machinesRequired = Math.max(1, Math.ceil(requiredDailyQty / Math.max(perMachineDailyCapacity, 0.000001)));
      const totalMachineHours = requiredMachineMinutes / 60;
      const availableMachineHours = count * availableMinutesPerMachine / 60;
      const utilizationPct = availableMachineHours > 0 ? Math.min(100, totalMachineHours / availableMachineHours * 100) : 0;
      const idleHours = Math.max(0, availableMachineHours - totalMachineHours);
      return {
        ...input, cycleTimeSeconds: cycle, machineCount: count, requiredMachineMinutes,
        dailyCapacity, availableMinutesPerMachine, idleMinutesPerMachine: idleHours * 60 / count,
        machinesRequired, requiredDailyQty, requiredShiftQty, totalMachineHours,
        availableMachineHours, utilizationPct, idleHours, machineFeasible: machinesRequired <= count,
      };
    });
    if (rows.some(row => row === null)) return null;
    const validRows = rows as NonNullable<typeof rows[number]>[];

    // Batch-wise sequential flow estimate; each downstream batch waits for its upstream batch.
    const batchCount = Math.ceil(quantity / transferBatchSize);
    const stageCompletion: number[][] = validRows.map(() => Array(batchCount).fill(0));
    validRows.forEach((row, processIndex) => {
      for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
        const batchQty = Math.min(transferBatchSize, quantity - batchIndex * transferBatchSize);
        const batchProcessingMinutes = (batchQty * row.cycleTimeSeconds / 60) / row.machineCount;
        const previousProcessCompletion = processIndex > 0 ? stageCompletion[processIndex - 1][batchIndex] : 0;
        const previousBatchCompletion = batchIndex > 0 ? stageCompletion[processIndex][batchIndex - 1] : 0;
        stageCompletion[processIndex][batchIndex] = Math.max(previousProcessCompletion, previousBatchCompletion) + batchProcessingMinutes;
      }
    });

    const bottleneck = validRows.reduce((min, row) => row.dailyCapacity < min.dailyCapacity ? row : min, validRows[0]);
    const dailyCapacity = Math.min(...validRows.map(row => row.dailyCapacity));
    // Delivery estimate is governed by the slowest process (the line bottleneck).
    // Batch-flow minutes remain available as a planning reference, not as the delivery decision.
    const batchFlowMinutes = stageCompletion[validRows.length - 1][batchCount - 1];
    const pipelineWorkingDays = dailyCapacity > 0 ? quantity / dailyCapacity : Infinity;
    const estimatedDays = Math.ceil(pipelineWorkingDays);
    const machineFeasible = validRows.every(row => row.machineFeasible && row.dailyCapacity >= requiredDailyQty);
    const requiredByDate = availableWorkingDays > 0 && machineFeasible && pipelineWorkingDays <= availableWorkingDays;

    return {
      rows: validRows, quantity, batchSize: transferBatchSize, batchCount,
      bottleneckProcess: bottleneck.processName, dailyCapacity,
      requiredDailyQty, requiredShiftQty, estimatedDays, pipelineWorkingDays, batchFlowMinutes,
      availableWorkingDays, machineFeasible, requiredByDate,
      totalMachineHours: validRows.reduce((sum, row) => sum + row.totalMachineHours, 0),
      totalAvailableMachineHours: validRows.reduce((sum, row) => sum + row.availableMachineHours, 0),
      totalIdleHours: validRows.reduce((sum, row) => sum + row.idleHours, 0),
    };
  }, [batchQuantity, planningDuration, processInputs, shiftCount, hoursPerShift, breakMinutesPerShift, workingDays, efficiencyPct, batchSize]);

  async function submitCalculation(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setMessage('');

    if (role !== 'Planner') return;
    if (!Number.isInteger(Number(batchQuantity)) || Number(batchQuantity) <= 0) { setError('Enter a valid Batch Quantity.'); return; }
    if (!Number.isInteger(Number(planningDuration)) || Number(planningDuration) <= 0) { setError('Enter a valid Planning Duration in working days.'); return; }
    if (!processInputs.length) { setError('Add at least one process to calculate capacity.'); return; }
    if (!calculations) { setError('Enter a valid cycle time for every Production Planning process and check the shift settings.'); return; }

    setSaving(true);

    const record: CapacityPlanRecord = {
      id: new Date().toISOString(),
      orderId: '',
      productName: 'Batch Plan',
      partNumber: '',
      orderQuantity: calculations.quantity,
      deliveryDate: new Date().toISOString().slice(0, 10),
      shiftCount: Number(shiftCount),
      hoursPerShift: Number(hoursPerShift),
      breakMinutesPerShift: Number(breakMinutesPerShift),
      workingDays: Number(workingDays),
      availableWorkingDays: calculations.availableWorkingDays,
      efficiencyPct: Number(efficiencyPct),
      batchSize: calculations.batchSize,
      batchCount: calculations.batchCount,
      processes: calculations.rows,
      bottleneckProcess: calculations.bottleneckProcess,
      dailyCapacity: calculations.dailyCapacity,
      estimatedDays: calculations.estimatedDays,
      requiredByDate: calculations.requiredByDate,
      status: 'Pending Approval',
      supervisorEmail: email,
      submittedAt: new Date().toISOString(),
      managerComment: '',
    };

    const payload = {
      id: record.id,
      orderId: '',
      orderQuantity: record.orderQuantity,
      deliveryDate: record.deliveryDate,
      workingDays: record.workingDays,
      availableWorkingDays: record.availableWorkingDays,
      planningDurationDays: Number(planningDuration),
      shiftCount: record.shiftCount,
      hoursPerShift: record.hoursPerShift,
      breakMinutesPerShift: record.breakMinutesPerShift,
      efficiencyPct: record.efficiencyPct,
      batchSize: record.batchSize,
      requiredDailyQty: calculations.requiredDailyQty,
      requiredShiftQty: calculations.requiredShiftQty,
      bottleneckProcess: record.bottleneckProcess,
      dailyCapacity: record.dailyCapacity,
      estimatedDays: record.estimatedDays,
      requiredByDate: record.requiredByDate,
      totalMachineHours: calculations.totalMachineHours,
      totalAvailableMachineHours: calculations.totalAvailableMachineHours,
      totalIdleHours: calculations.totalIdleHours,
      supervisorEmail: record.supervisorEmail,
      submittedAt: record.submittedAt,
      processes: record.processes,
    };

    try {
      const response = await fetch(API_URL, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'saveCapacityPlan', data: payload }),
      });

      const responseText = await response.text();
      let result: Record<string, unknown>;
      try {
        result = JSON.parse(responseText) as Record<string, unknown>;
      } catch {
        throw new Error(`Capacity calculation returned unreadable data: ${responseText.trim() || `HTTP ${response.status}`}`);
      }

      if (!response.ok || result.success !== true) {
        throw new Error(String(result.message || result.error || 'Unable to save capacity calculation.'));
      }

      setPlans(current => [record, ...current]);
      setMessage('Capacity calculation saved and submitted for Manager approval.');
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save capacity calculation.');
    } finally {
      setSaving(false);
    }
  }

  async function reviewPlan(planId: string, status: 'Approved' | 'Rejected') {
    const comment = reviewComments[planId] || '';
    if (status === 'Rejected' && !comment.trim()) { setError('Please add a comment before rejecting a calculation.'); return; }
    const selectedPlan = plans.find(plan => plan.id === planId);
    if (!selectedPlan || !selectedPlan.submittedAt) { setError('Capacity plan reference is missing. Refresh the plans and try again.'); return; }
    setError(''); setMessage('');
    try {
      const response = await fetch(API_URL, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'updateCapacityPlanStatus',
          submittedAt: selectedPlan.submittedAt,
          status,
          reviewedBy: email,
          managerComment: comment.trim(),
        }),
      });
      const raw = await response.text();
      let result: Record<string, unknown>;
      try { result = JSON.parse(raw) as Record<string, unknown>; }
      catch { throw new Error(`Manager approval returned an unreadable response: ${raw.trim() || `HTTP ${response.status}`}`); }
      if (!response.ok || result.success !== true) {
        throw new Error(String(result.error || result.message || 'Unable to save Manager decision.'));
      }
      setPlans(current => current.map(plan => plan.id === planId ? { ...plan, status, managerComment: comment.trim() } : plan));
      setMessage(`${planId} ${status.toLowerCase()} successfully.`);
    } catch (reviewError) {
      setError(reviewError instanceof Error ? reviewError.message : 'Unable to save Manager decision.');
    }
  }

  const pendingPlans = plans.filter(plan => plan.status === 'Pending Approval');
  const visiblePlans = role === 'Manager' ? plans : plans.filter(plan => plan.supervisorEmail.toLowerCase() === email.toLowerCase());
  const filteredVisiblePlans = visiblePlans.filter(plan => {
    const submitted = new Date(plan.submittedAt);
    const submittedLocalDate = Number.isNaN(submitted.getTime())
      ? String(plan.submittedAt || '').slice(0, 10)
      : `${submitted.getFullYear()}-${String(submitted.getMonth() + 1).padStart(2, '0')}-${String(submitted.getDate()).padStart(2, '0')}`;
    const matchesDate = !planFilterDate || submittedLocalDate === planFilterDate;
    const matchesStatus = planFilterStatus === 'All' || plan.status === planFilterStatus;
    return matchesDate && matchesStatus;
  });

  return <div className="phase3-capacity-workspace">
    <section className="surface records-surface">
      <div className="section-heading"><div><span className="section-index">PHASE 03</span><div><h2>{role === 'Planner' ? 'Capacity Calculation' : 'Capacity Plan Approval'}</h2><p>{role === 'Planner' ? 'Calculate machine capacity using the sequential process route and submit it for approval.' : 'Review calculations submitted by Planners. Approve or reject each production capacity plan.'}</p></div></div><span className="draft-label">{role === 'Planner' ? 'PLANNER WORKSPACE' : `${pendingPlans.length} PENDING`}</span></div>
      {error && <p className="form-message" role="alert">{error}</p>}
      {role === 'Planner' ? <form className="entry-form" onSubmit={submitCalculation}>
        <div className="form-grid">
          <Field label="Batch Quantity"><input type="number" min="1" step="1" value={batchQuantity} onChange={event => setBatchQuantity(event.target.value)} required /></Field>
          <Field label="Planning Duration (Working Days)"><input type="number" min="1" step="1" value={planningDuration} onChange={event => setPlanningDuration(event.target.value)} required /><small>Default planning period: 5 working days.</small></Field>
          <Field label="Shifts per Day"><input type="number" min="1" max="4" value={shiftCount} onChange={event => setShiftCount(event.target.value)} required /></Field>
          <Field label="Hours per Shift"><input type="number" min="1" max="24" step="0.5" value={hoursPerShift} onChange={event => setHoursPerShift(event.target.value)} required /></Field>
          <Field label="Break Time per Shift (minutes)"><input type="number" min="0" max="1439" step="1" value={breakMinutesPerShift} onChange={event => setBreakMinutesPerShift(event.target.value)} required /><small>Default 60 minutes (1 hour) per shift.</small></Field>
          <Field label="Factory Working Schedule"><input value="Monday to Saturday (Sunday off)" readOnly /><small>Working-day duration is entered above. Factory holidays are not excluded yet.</small></Field>
          <Field label="Expected Efficiency (%)"><input type="number" min="1" max="100" value={efficiencyPct} onChange={event => setEfficiencyPct(event.target.value)} required /></Field>
        </div>
        <div className="section-heading" style={{ marginTop: 24 }}><div><span className="section-index">01</span><div><h2>Sequential Machine Route</h2><p>Cycle time and machine count are entered for each process in sequence.</p></div></div></div>
        {routeLoading ? <div className="empty-state">Loading Production Planning process and machine assignments…</div> : <><datalist id="phase3-process-options">{PHASE3_PROCESS_DEFAULTS.map(process => <option key={process.processName} value={process.processName} />)}</datalist><datalist id="phase3-machine-options">{phase3Machines.map(machine => <option key={machine.id} value={`${machine.id} — ${machine.name}`} />)}</datalist><div className="table-wrap"><table><thead><tr><th>Sequence</th><th>Include in Order?</th><th>Process</th><th>Machine (select from active Machine Master)</th><th>Cycle Time (sec / piece)</th><th>Selected Machines</th></tr></thead><tbody>{processInputs.map((input, index) => <tr key={input.journeyId}><td>{input.sequence}</td><td><label style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><input type="checkbox" aria-label={`Include ${input.processName} in order`} checked={input.includedInOrder} onChange={event => setProcessInputs(current => current.map((item, i) => i === index ? { ...item, includedInOrder: event.target.checked } : item))} /><span>Required</span></label></td><td><input aria-label={`Process name ${index + 1}`} type="text" list="phase3-process-options" value={input.processName} placeholder="Select or type process name" onChange={event => updateProcessName(index, event.target.value)} /></td><td><><input aria-label={`Search or select machine for ${input.processName}`} type="text" list="phase3-machine-options" value={phase3MachineSearchValues[input.journeyId] ?? (() => { const selected = phase3Machines.find(machine => machine.id === input.machineId); return selected ? `${selected.id} — ${selected.name}` : ''; })()} placeholder="Search or select active machine" onChange={event => { const value = event.target.value; setPhase3MachineSearchValues(current => ({ ...current, [input.journeyId]: value })); const normalized = value.trim().toLowerCase(); const match = phase3Machines.find(machine => machine.id.toLowerCase() === normalized || machine.name.toLowerCase() === normalized || `${machine.id} — ${machine.name}`.toLowerCase() === normalized); updateProcessMachine(index, match?.id || ''); }} /></></td><td><input aria-label={`Cycle time for ${input.processName || `process ${index + 1}`}`} type="number" min="0.01" step="0.01" value={input.cycleTimeSeconds} onChange={event => updateProcessCycleTime(index, event.target.value)} placeholder="Select machine first" disabled={!input.machineId} /></td><td><input aria-label={`Selected machine count for ${input.processName}`} type="number" min="1" step="1" value={input.machineCount} onChange={event => setProcessInputs(current => current.map((item, i) => i === index ? { ...item, machineCount: event.target.value } : item))} disabled={!input.machineId} /></td></tr>)}</tbody></table></div><div className="form-actions"><span>{phase3Machines.length ? 'Select Required for each process included in this order. Unchecked processes are skipped from capacity and delivery calculations. Choose an active machine for each required process.' : 'No active machines were loaded from Machine Master. Check Production Planning machine dropdown and click Refresh Route.'}</span><div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}><button type="button" className="secondary-button" onClick={addProcessRow}>＋ Add Process</button><button type="button" className="secondary-button" onClick={() => void refreshPhase3Route()}>Refresh Route</button></div></div></>}
        {calculations && <><div className="section-heading" style={{ marginTop: 24 }}><div><span className="section-index">02</span><div><h2>Capacity Calculation Results</h2><p>Batch requirement, process capacity, machine loading and planning feasibility.</p></div></div></div><section className="kpi-grid"><article className="kpi-card"><small>Required Daily Production</small><strong>{calculations.requiredDailyQty.toLocaleString('en-IN')}</strong><span>pieces / day</span></article><article className="kpi-card"><small>Required Per Shift</small><strong>{calculations.requiredShiftQty.toLocaleString('en-IN')}</strong><span>pieces / shift</span></article><article className="kpi-card"><small>Bottleneck Process</small><strong>{calculations.bottleneckProcess}</strong><span>Lowest daily process capacity</span></article><article className="kpi-card"><small>Planning Feasibility</small><strong>{calculations.requiredByDate ? 'Feasible' : 'Not Feasible / At Risk'}</strong><span>{calculations.estimatedDays} estimated working days · {calculations.availableWorkingDays} available</span></article></section><section className="kpi-grid"><article className="kpi-card"><small>Total Machine Workload</small><strong>{calculations.totalMachineHours.toFixed(2)} hrs</strong><span>Across all listed processes</span></article><article className="kpi-card"><small>Available Machine Time</small><strong>{calculations.totalAvailableMachineHours.toFixed(2)} hrs</strong><span>All machines combined</span></article><article className="kpi-card"><small>Estimated Idle Time</small><strong>{calculations.totalIdleHours.toFixed(2)} hrs</strong><span>Aggregate planning estimate</span></article><article className="kpi-card"><small>Line Daily Capacity</small><strong>{calculations.dailyCapacity.toLocaleString('en-IN')}</strong><span>pieces / day at bottleneck</span></article><article className="kpi-card"><small>Total Required Machines</small><strong>{calculations.rows.reduce((total, row) => total + row.machineCount, 0).toLocaleString('en-IN')}</strong><span>Across all required processes</span></article></section><p className="form-message">Planning basis: {calculations.quantity.toLocaleString('en-IN')} pieces ÷ {Math.max(1, calculations.availableWorkingDays)} planned working days. Per-shift target is daily target ÷ {Number(shiftCount)} shifts. Break time and expected efficiency are deducted. Working-day availability is an estimate based on working days per week; holidays, setup time, downtime and maintenance are not included. Idle time is an estimate, not a live machine-state measurement.</p><div className="table-wrap"><table><thead><tr><th>Process</th><th>Cycle Time</th><th>Machines Available</th><th>Daily Target</th><th>Shift Target</th><th>Total Workload (hrs)</th><th>Available Machine Time (hrs)</th><th>Utilization</th><th>Idle / Machine (hrs)</th><th>Machines Required</th><th>Capacity Check</th></tr></thead><tbody>{calculations.rows.map(row => <tr key={row.journeyId}><td>{row.processName}</td><td>{row.cycleTimeSeconds} sec</td><td>{row.machineCount}</td><td>{row.requiredDailyQty.toLocaleString('en-IN')}</td><td>{row.requiredShiftQty.toLocaleString('en-IN')}</td><td>{row.totalMachineHours.toFixed(2)}</td><td>{row.availableMachineHours.toFixed(2)}</td><td>{row.utilizationPct.toFixed(1)}%</td><td>{(row.idleMinutesPerMachine / 60).toFixed(2)}</td><td>{row.machinesRequired}</td><td>{row.machineFeasible && row.dailyCapacity >= row.requiredDailyQty ? 'Sufficient' : 'Insufficient'}</td></tr>)}</tbody></table></div><p className="form-message">Batch plan: {calculations.batchCount.toLocaleString('en-IN')} batches × up to {calculations.batchSize.toLocaleString('en-IN')} pieces. Bottleneck-based completion estimate: {calculations.pipelineWorkingDays.toFixed(2)} working days. Batch-flow processing reference: {(calculations.batchFlowMinutes / 60).toFixed(2)} hours (simplified; excludes setup, transfer delays and downtime). Planning feasibility uses the bottleneck daily capacity and selected planning duration.</p></>}
        <div className="form-actions"><span>Review the calculated figures before submitting.</span><button className="primary-button save-button" type="submit" disabled={saving || !calculations}>{saving ? 'Submitting…' : 'Submit for Manager Approval'}</button></div>
      </form> : <>
        <div className="kpi-grid"><article className="kpi-card"><small>Pending Approval</small><strong>{pendingPlans.length}</strong><span>Awaiting your review</span></article><article className="kpi-card"><small>Approved</small><strong>{plans.filter(plan => plan.status === 'Approved').length}</strong><span>Approved capacity plans</span></article><article className="kpi-card"><small>Rejected</small><strong>{plans.filter(plan => plan.status === 'Rejected').length}</strong><span>Returned for correction</span></article></div>
      </>}
    </section>
    <section className="surface records-surface">
      <div className="section-heading"><div><span className="section-index">03</span><div><h2>{role === 'Manager' ? 'Submitted Calculations' : 'My Submitted Calculations'}</h2><p>Calculation history and approval status</p></div></div></div>
      <div className="form-grid" style={{ gridTemplateColumns: 'minmax(200px, 240px) minmax(200px, 240px)', marginBottom: 16 }}>
        <Field label="Submission Date"><input type="date" value={planFilterDate} onChange={event => setPlanFilterDate(event.target.value)} /></Field>
        <Field label="Approval Status"><select value={planFilterStatus} onChange={event => setPlanFilterStatus(event.target.value)}><option value="All">All statuses</option><option value="Pending Approval">Pending Approval</option><option value="Approved">Approved</option><option value="Rejected">Rejected</option></select></Field>
      </div>
      {filteredVisiblePlans.length === 0 ? <div className="empty-state">No capacity calculations match the selected date and status.</div> : filteredVisiblePlans.map(plan => <article key={plan.id} style={{ border: '1px solid #dbe3ec', borderRadius: 10, padding: 16, marginBottom: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}><div><b>{plan.id} · {plan.orderId}</b><div style={{ color: '#64748b', fontSize: 13 }}>{plan.productName} · {plan.partNumber || 'No part number'} · Qty {plan.orderQuantity.toLocaleString('en-IN')}</div><div style={{ color: '#64748b', fontSize: 12 }}>Submitted by {plan.supervisorEmail} · {new Date(plan.submittedAt).toLocaleString('en-IN')}</div></div><span className={`machine-status ${plan.status === 'Approved' ? 'active' : plan.status === 'Rejected' ? 'inactive' : ''}`}>{plan.status}</span></div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, marginTop: 14, fontSize: 13 }}><span>Required daily: <b>{Math.ceil(plan.orderQuantity / Math.max(1, plan.availableWorkingDays || plan.workingDays)).toLocaleString('en-IN')}</b></span><span>Required per shift: <b>{Math.ceil(plan.orderQuantity / Math.max(1, plan.availableWorkingDays || plan.workingDays) / Math.max(1, plan.shiftCount)).toLocaleString('en-IN')}</b></span><span>Daily capacity: <b>{plan.dailyCapacity.toLocaleString('en-IN')}</b></span><span>Bottleneck: <b>{plan.bottleneckProcess}</b></span><span>Estimated days: <b>{plan.estimatedDays}</b></span><span>Batch size: <b>{(plan.batchSize || plan.orderQuantity).toLocaleString('en-IN')}</b></span><span>Batches: <b>{plan.batchCount || 1}</b></span><span>Delivery: <b>{plan.requiredByDate ? 'Feasible' : 'Not Feasible / At Risk'}</b></span></div>
        <div className="table-wrap" style={{ marginTop: 12 }}><table><thead><tr><th>Sequence</th><th>Process</th><th>Machine</th><th>Cycle Time</th><th>Machine Count</th><th>Daily Capacity</th></tr></thead><tbody>{plan.processes.map(process => <tr key={process.journeyId}><td>{process.sequence}</td><td>{process.processName}</td><td>{process.machineId}</td><td>{process.cycleTimeSeconds} sec</td><td>{process.machineCount}</td><td>{process.dailyCapacity.toLocaleString('en-IN')}</td></tr>)}</tbody></table></div>
        {plan.managerComment && <p className="form-message">Manager comment: {plan.managerComment}</p>}
        {role === 'Manager' && plan.status === 'Pending Approval' && <div style={{ marginTop: 12 }}><Field label="Review Comment"><textarea value={reviewComments[plan.id] || ''} onChange={event => setReviewComments(current => ({ ...current, [plan.id]: event.target.value }))} placeholder="Add approval note or rejection reason" /></Field><div className="form-actions"><span>Approval records the decision for this submitted plan.</span><div style={{ display: 'flex', gap: 8 }}><button type="button" className="secondary-button" onClick={() => reviewPlan(plan.id, 'Rejected')}>Reject</button><button type="button" className="primary-button" onClick={() => reviewPlan(plan.id, 'Approved')}>Approve</button></div></div></div>}
      </article>)}
    </section>
    <p className="form-message">Phase 3 calculation and approval are currently stored in this browser for the first UI implementation. The next integration step is to add dedicated Google Sheets / Apps Script actions so Planner submissions and Manager decisions sync across devices.</p>
  </div>;
}

function App() {



  const [role, setRole] = useState<Role | null>(getSavedDemoRole)



const [managerPage, setManagerPage] = useState<
  'dashboard' | 'machine-management' | 'order-management' | 'order-tracking' | 'production-planning' | 'phase3-capacity'
>('dashboard')


  const [email, setEmail] = useState(() => {
    const savedRole = getSavedDemoRole();
    return demoAccounts.find((account) => account.role === savedRole)?.email || '';
  })



  const [password, setPassword] = useState('')



  const [showPassword, setShowPassword] = useState(false)



  const [loginMessage, setLoginMessage] = useState('')



  const [entries, setEntries] = useState<Entry[]>(loadEntries)

  const entriesLoadVersion = useRef(0)



  // Load production history from Apps Script on page load.

  useEffect(() => {

    let cancelled = false



    async function loadBackendEntries() {

      try {

        const versionAtRequest = entriesLoadVersion.current

        const records = await fetchBackendEntries()

        if (!cancelled && versionAtRequest === entriesLoadVersion.current) setEntries(records)

      } catch (error) {

        console.error('Unable to load production records from backend:', error)

        if (!cancelled) {

          const detail = error instanceof Error ? error.message : 'Unknown error'

          window.alert(`Unable to load production records: ${detail}`)

        }

      }

    }



    void loadBackendEntries()

    return () => { cancelled = true }

  }, [])



  const [machines, setMachines] = useState<Machine[]>(() => loadStored<Machine>(machinesStorageKey))

  const [machineSyncState, setMachineSyncState] = useState<'loading' | 'loaded' | 'error'>('loading')

useEffect(() => {
  let cancelled = false;

  async function loadProblemLog() {
    try {
      const problems = await fetchBackendProblems();

      if (!cancelled) {
        setProblemLogEntries(problems);
      }
    } catch (error) {
      console.error('Unable to load Problem Log:', error);
    }
  }

  void loadProblemLog();

  return () => {
    cancelled = true;
  };
}, []);

  useEffect(() => {
    let cancelled = false;
    async function loadOrders() {
      setOrdersLoading(true);
      try {
        const records = await fetchBackendOrders();
        if (!cancelled) setOrders(records);
      } catch (error) {
        console.error('Unable to load orders:', error);
        if (!cancelled) setOrderMessage(error instanceof Error ? error.message : 'Unable to load orders.');
      } finally {
        if (!cancelled) setOrdersLoading(false);
      }
    }
    void loadOrders();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {

    let cancelled = false

    async function loadMachines() {

      try {

        const records = await fetchBackendMachines()

        if (!cancelled) { setMachines(records); setMachineSyncState('loaded') }

      } catch (error) {

        console.error('Unable to load machines from Google Sheets:', error)

        if (!cancelled) {

          setMachineSyncState('error')

          const detail = error instanceof Error ? error.message : 'Unknown error'

          window.alert(`Unable to load machines from Google Sheets. Check your internet connection and Apps Script deployment. ${detail}`)

        }

      }

    }

    void loadMachines()

    return () => { cancelled = true }

  }, [])



  const [targets, setTargets] = useState<MachineTarget[]>(() => loadStored<MachineTarget>(targetsStorageKey))



  useEffect(() => {



    try {



      window.localStorage.setItem(entriesStorageKey, JSON.stringify(entries))



    } catch {



      // Keep the in-memory demo usable if browser storage is unavailable.



    }



  }, [entries])



  useEffect(() => { window.localStorage.setItem(machinesStorageKey, JSON.stringify(machines)) }, [machines])



  useEffect(() => { window.localStorage.setItem(targetsStorageKey, JSON.stringify(targets)) }, [targets])



  const [summaryCounts, setSummaryCounts] = useState({ productionEntries: 0, openProblems: 0 })
  const openProblems = summaryCounts.openProblems



  // Always open the Manager Dashboard on today's local date.
  // Managers can still manually select any previous date using the date filter.
  const [filterDate, setFilterDate] = useState(() =>
    new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  )



  const [filterShift, setFilterShift] = useState('All shifts')



  const [filterMachine, setFilterMachine] = useState('All machines')

  // Refresh Manager dashboard from the Supervisor tracking sheet whenever the selected date/page changes.
  useEffect(() => {
    if (role !== 'Manager' || managerPage !== 'dashboard') return;
    let cancelled = false;
    const refreshManagerRecords = async () => {
      try {
        const versionAtRequest = ++entriesLoadVersion.current;
        const latest = await fetchSupervisorEntriesForManager(machines);
        if (!cancelled && versionAtRequest === entriesLoadVersion.current) setEntries(latest);
      } catch (error) {
        console.error('Manager dashboard could not refresh Supervisor tracking records:', error);
      }
    };
    void refreshManagerRecords();
    const onFocus = () => void refreshManagerRecords();
    const onVisible = () => { if (document.visibilityState === 'visible') void refreshManagerRecords(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => { cancelled = true; window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onVisible); };
  }, [role, managerPage, filterDate, machines]);

  const [problemStatuses, setProblemStatuses] = useState<Record<string, ProblemStatus>>({})
  
  const [problemLogEntries, setProblemLogEntries] = useState<ProblemLogEntry[]>([]); 
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [orderTrackingSearch, setOrderTrackingSearch] = useState('');
  const [selectedTrackingOrderId, setSelectedTrackingOrderId] = useState('');
  const [orderSaving, setOrderSaving] = useState(false);
  const [orderMessage, setOrderMessage] = useState('');
  const [processJourneys, setProcessJourneys] = useState<ProcessJourneyRecord[]>([]);
  const [processJourneyLoading, setProcessJourneyLoading] = useState(false);
  const [processJourneySaving, setProcessJourneySaving] = useState(false);
  const [processJourneyMessage, setProcessJourneyMessage] = useState('');
  const [planningProcess, setPlanningProcess] = useState('Turning');
  const [planningMachineId, setPlanningMachineId] = useState('');
  const [planningMachineSearch, setPlanningMachineSearch] = useState('');
  const [planningDate, setPlanningDate] = useState(todayDate());
  const [planningBatchId, setPlanningBatchId] = useState('');
  const [planningQty, setPlanningQty] = useState('');
  const activeMachines = machines.filter((machine) => machine.status === 'Active');
  const planningSequence = PROCESS_SEQUENCE_MAP[planningProcess] ?? '';
  const selectedPlanningMachine = activeMachines.find((machine) => machine.id === planningMachineId);
  const planningBatchOptions = Array.from(new Set(processJourneys.filter((plan) => Number(plan.Process_Sequence) === Number(planningSequence) - 1 && Number(planningSequence) > 1 && String(plan.Batch_ID || '').trim()).map((plan) => String(plan.Batch_ID).trim())));
  const selectedPlanningPrevious = processJourneys.find((plan) => String(plan.Batch_ID || '') === planningBatchId && Number(plan.Process_Sequence) === Number(planningSequence) - 1);
  const planningQtySuggested = Number(planningSequence) === 1 ? '' : String(Math.max(0, Number(selectedPlanningPrevious?.Completed_Qty || 0)) || '');
  const [progressJourneyId, setProgressJourneyId] = useState('');
  const [progressCompletedQty, setProgressCompletedQty] = useState('');
  const [progressSaving, setProgressSaving] = useState(false);


  useEffect(() => {
    let cancelled = false;
    async function loadProcessJourney() {
      setProcessJourneyLoading(true);
      try {
        const records = await fetchBackendProcessJourney();
        if (!cancelled) setProcessJourneys(records);
      } catch (error) {
        console.error('Unable to load production plans:', error);
        if (!cancelled) setProcessJourneyMessage(error instanceof Error ? error.message : 'Unable to load production plans.');
      } finally {
        if (!cancelled) setProcessJourneyLoading(false);
      }
    }
    void loadProcessJourney();
    return () => { cancelled = true; };
  }, []);


  const [orderForm, setOrderForm] = useState<OrderFormState>({
    orderDate: todayDate(), customerName: '', productName: '', partNumber: '',
    orderQuantity: '', materialSpecification: '', deliveryDate: '',
    priority: 'Normal', remarks: '',
  });


  const [problemDateFilter, setProblemDateFilter] = useState(todayDate())

  const [problemMachineFilter, setProblemMachineFilter] = useState('All machines')

  const [problemShiftFilter, setProblemShiftFilter] = useState('All shifts')

  const [problemStatusFilter, setProblemStatusFilter] = useState<'All' | ProblemStatus>('All')

  const [problemSearch, setProblemSearch] = useState('')



  const [form, setForm] = useState({ date: todayDate(), shift: 'Morning', machine: '', product: '', actual: '', rejected: '0', reason: '', otherReason: '', shortfallReason: '', shortfallOtherReason: '' })



  const applicableTarget = targets.find((item) => item.machineId === form.machine && item.date === form.date)



  const actualQuantity = Number(form.actual || 0)



  const rejectedQuantity = Number(form.rejected || 0)



  const targetQuantity = applicableTarget?.quantity ?? 0



  const shortfallQuantity = Math.max(0, targetQuantity - actualQuantity)
  void shortfallQuantity; // Retained for the legacy production-entry calculation.



  const showShortfallDetails = !!applicableTarget && form.actual !== '' && actualQuantity < targetQuantity



  const showRejectionDetails = rejectedQuantity > 0



  const good = Math.max(0, actualQuantity - rejectedQuantity)
  void good; // Retained for the legacy production-entry calculation.



  const filtered = useMemo(() => {
    const savedDateEntries = entries.filter((entry) => entry.date === filterDate);
    const demoDateEntries = filterDate >= '2026-11-10' && filterDate <= '2026-11-19'
      && savedDateEntries.length === 0
      ? dateWiseDemoEntries.filter((entry) => entry.date === filterDate)
      : null;
    const dashboardEntries = demoDateEntries ?? entries;
    return dashboardEntries.filter((e) =>
      (!filterDate || e.date === filterDate) &&
      (filterShift === 'All shifts' || e.shift === filterShift) &&
      (filterMachine === 'All machines' || e.machine === filterMachine)
    );
  }, [entries, filterDate, filterShift, filterMachine])

  // Export only the Supervisor Production Entries currently visible under the Manager filters.
  // SpreadsheetML is an Excel-readable workbook format and avoids adding a new dependency.
  const downloadSupervisorEntriesExcel = () => {
    const xmlEscape = (value: unknown) => String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');

    const dateLabel = filterDate ? filterDate.split('-').reverse().join('-') : 'All_Dates';
    const headers = [
      'Production Date', 'Shift', 'Employee Name', 'Machine', 'Machine Number',
      'Part Number', 'Target', 'Actual', 'Good Qty', 'Rejected', 'Achievement',
      'Shortfall', 'Shortfall Reason', 'Rejection Reason',
    ];

    const headerCells = headers.map((header) =>
      `<Cell ss:StyleID="Header"><Data ss:Type="String">${xmlEscape(header)}</Data></Cell>`
    ).join('');

    const dataRows = filtered.map((entry) => {
      const matchedMachine = machines.find((machine) => machine.id === entry.machine);
      const achievement = entry.target ? Math.round(entry.actual / entry.target * 100) : 0;
      const shortfall = Math.max(0, (entry.target ?? 0) - entry.actual);
      const values: Array<{ value: unknown; type: 'String' | 'Number' }> = [
        { value: entry.date ? entry.date.split('-').reverse().join('-') : '', type: 'String' },
        { value: entry.shift || '—', type: 'String' },
        { value: entry.employeeName || '—', type: 'String' },
        { value: matchedMachine?.name || entry.machine || '—', type: 'String' },
        { value: entry.machineNumber || matchedMachine?.machineNumber || '—', type: 'String' },
        { value: entry.partNumber || entry.product || matchedMachine?.serialNumber || '—', type: 'String' },
        { value: Number(entry.target || 0), type: 'Number' },
        { value: Number(entry.actual || 0), type: 'Number' },
        { value: Number(entry.good || 0), type: 'Number' },
        { value: Number(entry.rejected || 0), type: 'Number' },
        { value: `${achievement}%`, type: 'String' },
        { value: shortfall, type: 'Number' },
        { value: entry.target > entry.actual ? (entry.shortfallReason || '—') : '—', type: 'String' },
        { value: entry.rejected > 0 ? (entry.rejectionReason || '—') : '—', type: 'String' },
      ];
      return `<Row>${values.map(({ value, type }) =>
        `<Cell><Data ss:Type="${type}">${xmlEscape(value)}</Data></Cell>`
      ).join('')}</Row>`;
    }).join('');

    const workbook = `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Styles><Style ss:ID="Header"><Font ss:Bold="1"/><Interior ss:Color="#DCEAF7" ss:Pattern="Solid"/></Style></Styles>
 <Worksheet ss:Name="Supervisor Entries"><Table><Row>${headerCells}</Row>${dataRows}</Table></Worksheet>
</Workbook>`;

    const blob = new Blob([workbook], { type: 'application/vnd.ms-excel;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Supervisor_Production_Entries_${dateLabel}.xls`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const backendProblemRows = problemLogEntries.map((problem) => {
    const entry = {
      date: problem.productionDate,
      shift: problem.shift,
      machine: problem.machineName,
      product: '',
      target: 0,
      actual: 0,
      shortfallReason: problem.shortfallReason,
    };
    const key = `${problem.productionDate}-${problem.machineName}-${problem.shift}-${problem.shortfallReason}`;
    return { entry, key, status: problemStatuses[key] ?? problem.status };
  });

  // Also show Supervisor production entries with a shortfall in the Problem Log.
  // Backend Problem Log rows take precedence so their saved statuses are retained.
  const supervisorShortfallRows = entries
    .filter((entry) => Number(entry.target || 0) > Number(entry.actual || 0) && Boolean(entry.shortfallReason?.trim()))
    .map((entry) => {
      const machineName = machines.find((machine) => machine.id === entry.machine)?.name || entry.machine;
      const problemEntry = {
        date: entry.date,
        shift: entry.shift,
        machine: machineName,
        product: entry.product || '',
        target: entry.target || 0,
        actual: entry.actual || 0,
        shortfallReason: entry.shortfallReason || '',
      };
      const key = `${problemEntry.date}-${problemEntry.machine}-${problemEntry.shift}-${problemEntry.shortfallReason}`;
      return { entry: problemEntry, key, status: problemStatuses[key] ?? 'Pending' as ProblemStatus };
    });

  const backendProblemKeys = new Set(backendProblemRows.map((row) => row.key));
  const problemRows = [
    ...backendProblemRows,
    ...supervisorShortfallRows.filter((row) => !backendProblemKeys.has(row.key)),
  ];

  const problemMachineOptions = Array.from(new Set(problemRows.map(({ entry }) => entry.machine).filter(Boolean)))

  const problemShiftOptions = Array.from(new Set(problemRows.map(({ entry }) => entry.shift).filter(Boolean)))

  const filteredProblemRows = problemRows.filter(({ entry }) =>

    (!problemDateFilter || entry.date === problemDateFilter) &&

    (problemMachineFilter === 'All machines' || entry.machine === problemMachineFilter) &&

    (problemShiftFilter === 'All shifts' || entry.shift === problemShiftFilter) &&

    (!problemSearch.trim() || `${entry.machine} ${machines.find((machine) => machine.id === entry.machine)?.name ?? ''} ${entry.shortfallReason ?? ''}`.toLowerCase().includes(problemSearch.trim().toLowerCase()))

  )

  const visibleProblemRows = filteredProblemRows.filter((row) => problemStatusFilter === 'All' || row.status === problemStatusFilter)

  const problemStatusCounts = visibleProblemRows.reduce((counts, row) => {

    counts[row.status] += 1

    return counts

  }, { Pending: 0, 'In Progress': 0, Resolved: 0 })







  async function saveProductionProgress(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProcessJourneyMessage('');
    const selectedPlan = processJourneys.find((plan) => String(plan.Journey_ID) === progressJourneyId);
    const completedQty = Number(progressCompletedQty);

    if (!selectedPlan || !Number.isFinite(completedQty) || completedQty < 0) {
      setProcessJourneyMessage('Select a saved process plan and enter a valid completed quantity.');
      return;
    }
    const plannedQty = Number(selectedPlan.Planned_Qty);
    const previousCompletedQty = Number(selectedPlan.Completed_Qty || 0);
    if (!Number.isFinite(plannedQty) || plannedQty <= 0 || completedQty > plannedQty) {
      setProcessJourneyMessage(`Completed quantity must be between 0 and ${selectedPlan.Planned_Qty}.`);
      return;
    }
    if (completedQty < previousCompletedQty) {
      setProcessJourneyMessage(`Completed quantity cannot be less than the already saved quantity (${previousCompletedQty}).`);
      return;
    }
    // UI accepts cumulative completed quantity; backend expects only the new increment.
    const incrementQty = completedQty - previousCompletedQty;

    setProgressSaving(true);
    try {
      const response = await fetch(SUPERVISOR_API_URL, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'updateProductionProgress',
          Journey_ID: selectedPlan.Journey_ID,
          Increment_Qty: incrementQty,
        }),
      });
      const result = await response.json();
      if (!response.ok || result.success !== true) {
        throw new Error(result.error || result.message || `Progress update failed (HTTP ${response.status}).`);
      }
      setProcessJourneys(await fetchBackendProcessJourney());
      setProgressCompletedQty(String(result.completedQty ?? completedQty));
      setProcessJourneyMessage(`Progress saved: ${result.completedQty ?? completedQty} completed, ${result.pendingQty ?? Math.max(0, plannedQty - completedQty)} pending.`);
    } catch (error) {
      setProcessJourneyMessage(error instanceof Error ? error.message : 'Unable to update production progress.');
    } finally { setProgressSaving(false); }
  }

  async function saveProductionPlan(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProcessJourneyMessage('');
    const quantity = Number(planningQty);
    const sequence = Number(planningSequence);
    if (!Number.isInteger(sequence) || sequence < 1 || !Number.isInteger(quantity) || quantity <= 0 || (sequence > 1 && !planningBatchId)) {
      setProcessJourneyMessage(sequence > 1 ? 'Select the Batch ID and enter a valid Batch Quantity.' : 'Enter a valid Batch Quantity.'); return;
    }
    if (sequence > 1 && quantity !== Number(selectedPlanningPrevious?.Completed_Qty || 0)) {
      setProcessJourneyMessage(`Batch Quantity must match previous process completed quantity (${Number(selectedPlanningPrevious?.Completed_Qty || 0)}).`); return;
    }
    setProcessJourneySaving(true);
    try {
      const response = await fetch(SUPERVISOR_API_URL, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({
        action: 'saveProductionPlan', Batch_ID: planningBatchId || undefined, Process_Sequence: sequence, Process_Name: planningProcess,
        Machine_ID: planningMachineId, Planned_Qty: quantity, Increment_Qty: 0, Planned_Date: planningDate, Plan_Date: planningDate,
      }) });
      const result = await response.json();
      if (!response.ok || result.success !== true) throw new Error(result.error || result.message || `Plan save failed (HTTP ${response.status}).`);
      setProcessJourneys(await fetchBackendProcessJourney());
      setProcessJourneyMessage(`Production plan saved${result.batchId ? ` for ${result.batchId}` : ''}.`);
      setPlanningBatchId(''); setPlanningQty(''); setPlanningMachineId(''); setPlanningMachineSearch(''); setPlanningDate(todayDate());
    } catch (error) { setProcessJourneyMessage(`Unable to save plan: ${error instanceof Error ? error.message : 'Unknown error'}`); }
    finally { setProcessJourneySaving(false); }
  }

async function saveOrderEntry(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setOrderMessage('');
    const quantity = Number(orderForm.orderQuantity);
    if (!orderForm.orderDate || !orderForm.customerName.trim() || !orderForm.productName.trim() ||
        !Number.isFinite(quantity) || quantity <= 0 || !orderForm.deliveryDate) {
      setOrderMessage('Please complete all required fields and enter a valid quantity.');
      return;
    }
    setOrderSaving(true);
    try {
      const payload = {
        action: 'saveOrder',
        orderDate: formatDateForSheet(orderForm.orderDate),
        customerName: orderForm.customerName.trim(),
        productName: orderForm.productName.trim(),
        partNumber: orderForm.partNumber.trim(),
        orderQuantity: quantity,
        materialSpecification: orderForm.materialSpecification.trim(),
        deliveryDate: formatDateForSheet(orderForm.deliveryDate),
        priority: orderForm.priority,
        remarks: orderForm.remarks.trim(),
      };
      const response = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
      });
      const responseText = await response.text();
      let result: { success?: boolean; message?: string; orderId?: string };
      try { result = JSON.parse(responseText); }
      catch { throw new Error('The order endpoint returned an unreadable response.'); }
      if (!response.ok || result.success !== true) {
        throw new Error(result.message || `Order save failed (HTTP ${response.status}).`);
      }
      setOrders(await fetchBackendOrders());
      setOrderMessage(`Order ${result.orderId || ''} saved successfully.`);
      setOrderForm({
        orderDate: todayDate(), customerName: '', productName: '', partNumber: '',
        orderQuantity: '', materialSpecification: '', deliveryDate: '',
        priority: 'Normal', remarks: '',
      });
    } catch (error) {
      setOrderMessage(`Unable to save order: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      setOrderSaving(false);
    }
  }

  function login(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const account = demoAccounts.find(
      (item) =>
        item.email === email.trim().toLowerCase() &&
        item.password === password
    );

    if (!account) {
      setLoginMessage('Those demo credentials do not match. Choose a demo account below.');
      return;
    }

    localStorage.setItem(DEMO_ROLE_STORAGE_KEY, account.role);
    setLoginMessage('');
    setRole(account.role);
  }

  function logout() {
    localStorage.removeItem(DEMO_ROLE_STORAGE_KEY);
    setRole(null);
    setPassword('');
    setEmail('');
    setLoginMessage('');
  }

  // Keep the legacy save handler in the source without triggering noUnusedLocals.
  void saveEntry;



  async function saveEntry(event: React.FormEvent<HTMLFormElement>) {



    event.preventDefault()



    const rejected = Number(form.rejected || 0)



    const actual = Number(form.actual)



    const reason = form.reason === 'Other' ? form.otherReason.trim() : form.reason



    const shortfallReason = form.shortfallReason === 'Other' ? form.shortfallOtherReason.trim() : form.shortfallReason



    if (!activeMachines.some((machine) => machine.id === form.machine) || !applicableTarget || rejected > actual || (showRejectionDetails && !reason) || (showShortfallDetails && !shortfallReason)) return



    const payload = {



      Production_Date: form.date,



      Shift: form.shift,



      Machine_ID: form.machine,



      Product_Part: form.product.trim(),



      Target_Qty: applicableTarget.quantity,



      Actual_Qty: actual,



      Rejected_Qty: rejected,



      Good_Qty: actual - rejected,



      Remarks: reason || '',



      Supervisor_ID: email.trim().toLowerCase(),



    }







    try {











const response = await fetch(API_URL, {



  method: 'POST',



  headers: {



    'Content-Type': 'text/plain;charset=utf-8',



  },



  body: JSON.stringify(payload),



})











      if (!response.ok) throw new Error(`POST ${API_URL} returned HTTP ${response.status}.`)



      if (response.redirected && /accounts\.google\.com/i.test(response.url)) {



        throw new Error('The Apps Script endpoint redirected to Google sign-in.')



      }







      const responseText = await response.text()



      let result: unknown



      try {



        result = JSON.parse(responseText)



      } catch {



        throw new Error('The backend returned an unreadable response.')



      }



      const confirmation = result as { success?: unknown; status?: unknown }



      if (confirmation.success !== true && confirmation.status !== 'success') {



        throw new Error('The backend did not confirm that the entry was saved.')



      }





// Save shortfall to Problem_Log only when a reason is provided.

      if (showShortfallDetails && shortfallReason) {

        await saveProblemLogToSupabase({
          productionDate: payload.Production_Date,
          machineName:
            activeMachines.find((machine) => machine.id === form.machine)?.name
            || form.machine,
          shift: payload.Shift,
          problemType: 'Shortfall',
          shortfallReason,
        })

      }


      // Save rejection to Problem_Log only when a reason is provided.
      if (showRejectionDetails && reason) {
        await saveProblemLogToSupabase({
          productionDate: payload.Production_Date,
          machineName:
            activeMachines.find((machine) => machine.id === form.machine)?.name
            || form.machine,
          shift: payload.Shift,
          problemType: 'Rejection',
          rejectionReason: reason,
        });
      }


      entriesLoadVersion.current += 1

      const savedEntry: Entry = { date: payload.Production_Date, shift: payload.Shift, machine: payload.Machine_ID, product: payload.Product_Part, target: payload.Target_Qty, actual: payload.Actual_Qty, good: payload.Good_Qty, rejected: payload.Rejected_Qty, reason: reason || '—', remarks: payload.Remarks, shortfallReason: showShortfallDetails ? shortfallReason : undefined, rejectionReason: showRejectionDetails ? reason : undefined }

      setEntries((current) => [savedEntry, ...current])
      // After saving, re-read the shared Supervisor tracking source so Manager uses authoritative rows.
      try { setEntries(await fetchBackendEntries()); } catch (refreshError) { console.warn('Saved locally; tracking refresh failed:', refreshError); }


      setForm((current) => ({ ...current, product: '', actual: '', rejected: '0', reason: '', otherReason: '', shortfallReason: '', shortfallOtherReason: '' }))



    } catch (error) {



      const message = error instanceof Error ? error.message : 'Unknown network or backend error.'



      window.alert(`Unable to save production entry: ${message}`)



    }



  }







  const managerSums = filtered.reduce((a, e) => ({ target: a.target + (e.target ?? 0), actual: a.actual + e.actual, good: a.good + e.good, rejected: a.rejected + e.rejected }), { target: 0, actual: 0, good: 0, rejected: 0 })



  // Planning summaries use the same shared Google Sheets records as the plan
  // editor and Production Progress Update.
  const allPlanningRecords = processJourneys;

  // Manager planning KPIs and report are date-wise; default filterDate is today's local date.
  const selectedDateProcessJourneys = allPlanningRecords.map((journey) => {
    const raw = journey as ProcessJourneyRecord & Record<string, unknown>;
    const planned = Number(raw.Planned_Qty ?? raw.Planned_Quantity ?? raw.Planned ?? raw.plannedQty ?? 0) || 0;
    const completed = Number(raw.Completed_Qty ?? raw.Completed_Quantity ?? raw.Completed ?? raw.completedQty ?? 0) || 0;
    const rawDate = raw.Planned_Date ?? raw.Plan_Date ?? raw.Planning_Date ?? raw.plannedDate ?? raw.planned_date ?? raw.Created_Date ?? raw.Created_At ?? raw.Date ?? raw.date ?? '';
    // Missing dates stay blank and are excluded from date-filtered dashboard rows.
    const normalizedDate = normalizeSheetDate(rawDate);
    return {
      ...journey,
      Journey_ID: String(raw.Journey_ID ?? raw.Process_Journey_ID ?? raw.ID ?? ''),
      Order_ID: String(raw.Order_ID ?? raw.OrderId ?? raw['Order ID'] ?? ''),
      Process_Name: String(raw.Process_Name ?? raw.Process ?? raw.processName ?? ''),
      Machine_ID: String(raw.Machine_ID ?? raw.MachineId ?? raw.Machine ?? raw.machineId ?? ''),
      Planned_Qty: planned,
      Completed_Qty: completed,
      Pending_Qty: Math.max(0, planned - completed),
      Planned_Date: normalizedDate,
      Process_Status: String(raw.Process_Status ?? raw.Status ?? (completed >= planned && planned > 0 ? 'Completed' : completed > 0 ? 'In Progress' : 'Planned')),
    } as ProcessJourneyRecord;
  }).filter((journey) => normalizeSheetDate(journey.Planned_Date) === filterDate);

  const fixedPlanningRowsForDate = dateWisePlanningRows[filterDate];
  // Demo rows are shown only for the requested historical demo window.
  // From today onward, the Manager view must show actual Supervisor plans only.
  const managerPlanningDisplayRows = selectedDateProcessJourneys.length > 0
    ? selectedDateProcessJourneys
    : fixedPlanningRowsForDate ?? [];

  // KPI cards and the report table use the SAME displayed rows, preventing
  // the table from showing demo plans while the summary cards show zero.
// @ts-ignore -- retained to preserve existing project structure; currently unused.
  const planningSummary = managerPlanningDisplayRows.reduce(
    (summary, journey) => {
      const planned = Number(journey.Planned_Qty) || 0;
      const completed = Number(journey.Completed_Qty) || 0;
      // Always derive pending from planned/completed to avoid stale backend Pending_Qty.
      summary.planned += planned;
      summary.completed += completed;
      summary.pending += Math.max(0, planned - completed);
      const orderId = String(journey.Order_ID || '').trim();
      if (orderId) summary.orders.add(orderId);
      return summary;
    },
    { planned: 0, completed: 0, pending: 0, orders: new Set<string>() }
  );


  const managerKpis = [
    { label: 'Total Target', value: managerSums.target, meta: 'units planned', color: 'blue' },
    { label: 'Total Actual', value: managerSums.actual, meta: 'units produced', color: 'navy' },
    { label: 'Good Quantity', value: managerSums.good, meta: 'accepted units', color: 'green' },
    { label: 'Rejected Quantity', value: managerSums.rejected, meta: 'units rejected', color: 'red' },
    { label: 'Achievement', value: `${managerSums.target ? Math.round(managerSums.actual / managerSums.target * 100) : 0}%`, meta: 'of target achieved', color: 'purple' },
    { label: 'Shortfall', value: Math.max(0, managerSums.target - managerSums.actual), meta: 'units to target', color: 'amber' }
  ]







  if (!role) return <main className="login-page"><section className="login-shell">



    <div className="login-panel"><div className="brand"><div className="brand-mark">{icon('gear')}</div><div><strong>Kinetic Gears, Nagpur</strong><span>Production Monitoring System</span></div></div>



      <div className="login-content"><span className="eyebrow">PRODUCTION PORTAL</span><h1>Welcome back</h1><p className="login-intro">Sign in to continue to Production Monitoring</p>



        <form className="login-form" onSubmit={login}><label htmlFor="email">Email address</label><div className="input-wrap">{icon('mail')}<input id="email" type="email" autoComplete="username" placeholder="name@company.com" value={email} onChange={(e) => setEmail(e.target.value)} required /></div>



          <label htmlFor="password">Password</label><div className="input-wrap">{icon('lock')}<input id="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" placeholder="Enter your password" value={password} onChange={(e) => setPassword(e.target.value)} required /><button className="show-password" type="button" aria-label={showPassword ? 'Hide password' : 'Show password'} onClick={() => setShowPassword(!showPassword)}>{icon(showPassword ? 'eyeoff' : 'eye')}</button></div>



          {loginMessage && <p className="form-message" role="alert">{loginMessage}</p>}<button className="primary-button" type="submit">Login <span>{icon('arrow')}</span></button>



        </form>



      </div>



      <div className="demo-box"><div className="demo-title"><span>DEMO ACCESS</span><small>Select an account to autofill</small></div><div className="demo-cards">{demoAccounts.map((account) => <button className="demo-card" type="button" key={account.role} onClick={() => { setEmail(account.email); setPassword(account.password); setLoginMessage('') }}><span className="demo-avatar">{account.role[0]}</span><span className="demo-info"><strong>{account.role}</strong><small>{account.email}</small><small>Password: 1234</small></span><span className="demo-chevron">{icon('arrow')}</span></button>)}</div></div>



      <p className="login-footnote">Demo interface — Authentication is not connected</p>



    </div>



    <aside className="visual-panel"><div className="visual-photo"/><div className="visual-overlay"/><div className="visual-content"><div className="visual-kicker"><span/> PRECISION IN EVERY SHIFT</div><h2>Production.<br/>Quality.<br/><em>Performance.</em></h2><p className="visual-copy">Clear insight into every part, process, and production line.</p><div className="feature-list"><div>{icon('production')}<span>Track daily production</span></div><div>{icon('quality')}<span>Monitor rejected quantity</span></div><div>{icon('performance')}<span>Review machine performance</span></div></div><div className="visual-caption">ENGINEERED FOR BETTER OUTPUT</div></div><div className="image-credit">KINETIC GEARS · NAGPUR</div></aside>



  </section></main>







const pageTitle =
  managerPage === 'machine-management'
    ? 'Machine Management'
    : managerPage === 'order-tracking'
        ? 'Batch Tracking'
        : managerPage === 'production-planning'
          ? 'Production Planning'
          : managerPage === 'phase3-capacity'
            ? (role === 'Planner' ? 'Capacity Calculation' : 'Capacity Approval')
            : role === 'Supervisor'
            ? 'Supervisor Home'
            : role === 'Planner'
              ? 'Capacity Calculation'
              : 'Manager Production Dashboard'


  return <div className="workspace"><aside className="sidebar"><a className="side-brand" href="#home" onClick={(e) => e.preventDefault()}><span className="side-logo">{icon('gear')}</span><span><b>KINETIC GEARS</b><small>PRODUCTION SYSTEM</small></span></a><div className="side-label">WORKSPACE</div>{role !== 'Planner' && <button className={`nav-item${ managerPage === 'dashboard' ? ' active' : ''}`} onClick={() => setManagerPage('dashboard')}>{icon('grid')}<span>{role === 'Supervisor' ? 'Supervisor Home' : 'Production Dashboard'}</span></button>}{role === 'Manager' && <button className={`nav-item${managerPage === 'machine-management' ? ' active' : ''}`} onClick={() => setManagerPage('machine-management')}>{icon('gear')}<span>Machine Management</span></button>}{role === 'Manager' && (
  <button
    className={`nav-item${managerPage === 'order-tracking' ? ' active' : ''}`}
    onClick={() => setManagerPage('order-tracking')}
  >
    {icon('chart')}
    <span>Batch Tracking</span>
  </button>
)}{role === 'Manager' && (
  <button className={`nav-item${managerPage === 'phase3-capacity' ? ' active' : ''}`} onClick={() => setManagerPage('phase3-capacity')}>
    {icon('chart')}<span>Capacity Approval</span>
  </button>
)} {role === 'Supervisor' && (
  <button className={`nav-item${managerPage === 'production-planning' ? ' active' : ''}`} onClick={() => setManagerPage('production-planning')}>
    {icon('production')}<span>Production Planning</span>
  </button>
)}{role === 'Planner' && (
  <button className={`nav-item${managerPage === 'phase3-capacity' ? ' active' : ''}`} onClick={() => setManagerPage('phase3-capacity')}>
    {icon('chart')}<span>Capacity Calculation</span>
  </button>
)}<div className="sidebar-bottom"><div className="user-chip"><span className="user-avatar">{role[0]}</span><span><b>{role}</b><small>{email}</small></span></div><button className="logout-button" onClick={logout}>{icon('logout')}<span>Logout</span></button></div></aside>



    <main className="dashboard"><header className="dash-header"><div><div className="breadcrumb">WORKSPACE <span>/</span> {role === 'Supervisor' ? 'SUPERVISOR' : role === 'Planner' ? 'PLANNER' : 'MANAGER'}</div><h1>{pageTitle}</h1><p>{role === 'Supervisor' ? 'View assigned processes and record daily progress' : role === 'Planner' ? 'Calculate production capacity and submit plans for approval' : 'Plan and monitor machine processes, quality and dispatch'}</p></div><div className="header-date">{icon('calendar')}<span>{new Date().toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}</span></div></header>



    {role === 'Supervisor' && managerPage === 'dashboard' ? <><section className="summary-grid"><article className="summary-card"><span className="summary-icon blue">{icon('factory')}</span><div><small>Production Entries</small><strong>{summaryCounts.productionEntries}</strong><span className="summary-note">Saved production records</span></div></article><article className="summary-card"><span className="summary-icon amber">{icon('quality')}</span><div><small>Open Problems</small><strong>{openProblems}</strong><span className="summary-note">Needs review</span></div></article></section>



      <SupervisorHomeProductionTracking supervisorEmail={email} onSummaryCounts={setSummaryCounts} />


</> : <>{managerPage === 'dashboard' ? <><section className="filter-bar"><label>Date<input type="date" value={filterDate} onChange={(e) => setFilterDate(e.target.value)} /></label><label>Shift<select value={filterShift} onChange={(e) => setFilterShift(e.target.value)}><option>All shifts</option><option>Morning</option><option>Evening</option><option>Night</option></select></label><label>Machine<select value={filterMachine} onChange={(e) => setFilterMachine(e.target.value)}><option>All machines</option>{Array.from(new Set([...machines.map((m) => m.id), ...entries.map((e) => e.machine)])).map((m) => <option key={m}>{m}</option>)}</select></label></section><section className="kpi-grid">{managerKpis.map((item) => <article className="kpi-card" key={item.label} style={{
  backgroundColor: ({ blue: '#EAF3FF', navy: '#EEF1F5', green: '#E9F7EF', red: '#FDEDEC', purple: '#F2EDFC', amber: '#FFF5E5' } as Record<string, string>)[item.color] || '#FFFFFF',
  borderColor: ({ blue: '#CFE2FA', navy: '#D9E0E8', green: '#CDEBD8', red: '#F5D0CE', purple: '#E2D6F5', amber: '#F5E2BE' } as Record<string, string>)[item.color] || '#E5E7EB',
}}><span className={`kpi-dot ${item.color}`} /><small>{item.label}</small><strong>{item.value}</strong><span>{item.meta}</span></article>)}</section><section className="surface records-surface manager-table"><div className="section-heading"><div><span className="section-index">01</span><div><h2>Supervisor Production Entries</h2><p>Production records submitted by supervisors</p></div></div><div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}><span className="result-count">{filtered.length} MACHINES / RECORDS</span><button className="secondary-button" type="button" onClick={downloadSupervisorEntriesExcel} disabled={filtered.length === 0}>Download Excel</button></div></div><div className="table-wrap"><table><thead><tr><th>Shift</th><th>Employee Name</th><th>Machine</th><th>Machine Number</th><th>Part Number</th><th>Target</th><th>Actual</th><th>Good Qty.</th><th>Rejected</th><th>Achievement</th><th>Shortfall</th><th>Shortfall Reason</th><th>Rejection Reason</th></tr></thead><tbody>{filtered.map((e, i) => { const matchedMachine = machines.find((machine) => machine.id === e.machine); return <tr key={`${e.machine}-${i}`}><td>{e.shift || '—'}</td><td>{e.employeeName || '—'}</td><td><b className="machine-name">{icon('gear')}{matchedMachine?.name || e.machine}</b></td><td>{e.machineNumber || matchedMachine?.machineNumber || '—'}</td><td>{e.partNumber || e.product || matchedMachine?.serialNumber || '—'}</td><td>{e.target}</td><td>{e.actual}</td><td className="good-cell">{e.good}</td><td className={e.rejected ? 'reject-cell' : ''}>{e.rejected}</td><td><span className="achievement">{e.target ? Math.round(e.actual / e.target * 100) : 0}%</span></td><td>{Math.max(0, (e.target ?? 0) - e.actual)}</td><td>{e.target > e.actual ? (e.shortfallReason || '—') : '—'}</td><td>{e.rejected > 0 ? (e.rejectionReason || '—') : '—'}</td></tr>})}</tbody></table>{filtered.length === 0 && <div className="empty-state">No production records match these filters.</div>}</div></section><section className="surface records-surface manager-table"><div className="section-heading"><div><span className="section-index">02</span><div><h2>Production Problem Log</h2><p>{visibleProblemRows.length} problems match these filters</p></div></div></div><div className="manager-table-tools"><label>Production Date<input type="date" value={problemDateFilter} onChange={(event) => setProblemDateFilter(event.target.value)} /></label><label>Machine<select value={problemMachineFilter} onChange={(event) => setProblemMachineFilter(event.target.value)}><option>All machines</option>{problemMachineOptions.map((machine) => <option key={machine} value={machine}>{machine}</option>)}</select></label><label>Shift<select value={problemShiftFilter} onChange={(event) => setProblemShiftFilter(event.target.value)}><option>All shifts</option>{problemShiftOptions.map((shift) => <option key={shift} value={shift}>{shift}</option>)}</select></label><label>Status<select value={problemStatusFilter} onChange={(event) => setProblemStatusFilter(event.target.value as 'All' | ProblemStatus)}><option>All</option><option>Pending</option><option>In Progress</option><option>Resolved</option></select></label><input aria-label="Search machine ID, name, or shortfall reason" placeholder="Search machine or reason" value={problemSearch} onChange={(event) => setProblemSearch(event.target.value)} /><button className="secondary-button" type="button" onClick={() => { setProblemDateFilter(todayDate()); setProblemMachineFilter('All machines'); setProblemShiftFilter('All shifts'); setProblemStatusFilter('All'); setProblemSearch('') }}>Clear Filters</button></div><section className="kpi-grid"><article className="kpi-card"><small>Pending problems</small><strong>{problemStatusCounts.Pending}</strong></article><article className="kpi-card"><small>In Progress problems</small><strong>{problemStatusCounts['In Progress']}</strong></article><article className="kpi-card"><small>Resolved problems</small><strong>{problemStatusCounts.Resolved}</strong></article></section><div className="table-wrap"><table><thead><tr><th>Production Date</th><th>Shift</th><th>Machine</th><th>Shortfall Reason</th><th>Status</th></tr></thead><tbody>{visibleProblemRows.map(({ entry, key, status }) => <tr key={key}><td>{entry.date}</td><td>{entry.shift}</td><td><b>{entry.machine}</b></td><td>{entry.shortfallReason}</td><td><select aria-label={`Problem status for ${entry.machine} on ${entry.date}`} value={status} onChange={async (event) => {
  const newStatus = event.target.value as ProblemStatus;
  setProblemStatuses((current) => ({ ...current, [key]: newStatus }));
  try {
    const response = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'updateProblemStatus',
        productionDate: entry.date,
        machineName: entry.machine,
        shift: entry.shift,
        shortfallReason: entry.shortfallReason,
        status: newStatus,
      }),
    });
    const responseText = await response.text();
    let result: { success?: boolean; message?: string };
    try {
      result = JSON.parse(responseText);
    } catch {
      throw new Error('Problem status endpoint returned an unreadable response.');
    }
    if (!response.ok || result.success !== true) {
      throw new Error(result.message || 'Status update failed.');
    }
  } catch (error) {
    window.alert(error instanceof Error ? error.message : 'Status update failed.');
  }
}}><option>Pending</option><option>In Progress</option><option>Resolved</option></select></td></tr>)}</tbody></table>{visibleProblemRows.length === 0 && <div className="empty-state">No production problems match these filters.</div>}</div></section></> : null}{false && managerPage === 'order-management' && (
  <section className="surface records-surface">
    <div className="section-heading">
      <div><span className="section-index">01</span><div><h2>Order Registration</h2><p>Register customer orders and maintain order records</p></div></div>
      <span className="draft-label">ORDER TRACKING</span>
    </div>
    <form className="entry-form" onSubmit={saveOrderEntry}>
      <div className="form-grid">
        <Field label="Order Date"><input type="date" value={orderForm.orderDate} onChange={(event) => setOrderForm({ ...orderForm, orderDate: event.target.value })} required /></Field>
        <Field label="Customer Name"><input value={orderForm.customerName} onChange={(event) => setOrderForm({ ...orderForm, customerName: event.target.value })} placeholder="Enter customer name" required /></Field>
        <Field label="Product Name"><input value={orderForm.productName} onChange={(event) => setOrderForm({ ...orderForm, productName: event.target.value })} placeholder="Enter product name" required /></Field>
        <Field label="Part Number"><input value={orderForm.partNumber} onChange={(event) => setOrderForm({ ...orderForm, partNumber: event.target.value })} placeholder="Enter part number" /></Field>
        <Field label="Order Quantity"><input type="number" min="1" step="1" value={orderForm.orderQuantity} onChange={(event) => setOrderForm({ ...orderForm, orderQuantity: event.target.value })} placeholder="Enter quantity" required /></Field>
        <Field label="Material Specification"><input value={orderForm.materialSpecification} onChange={(event) => setOrderForm({ ...orderForm, materialSpecification: event.target.value })} placeholder="e.g. EN8, MS, EN24" /></Field>
        <Field label="Delivery Date"><input type="date" value={orderForm.deliveryDate} onChange={(event) => setOrderForm({ ...orderForm, deliveryDate: event.target.value })} required /></Field>
        <Field label="Priority"><select value={orderForm.priority} onChange={(event) => setOrderForm({ ...orderForm, priority: event.target.value })}><option>Normal</option><option>High</option><option>Urgent</option></select></Field>
        <Field label="Remarks" wide><input value={orderForm.remarks} onChange={(event) => setOrderForm({ ...orderForm, remarks: event.target.value })} placeholder="Optional remarks" /></Field>
      </div>
      <div className="form-actions"><span>Order ID and Order Status are generated automatically. New orders appear first.</span><button className="primary-button save-button" type="submit" disabled={orderSaving}>{orderSaving ? 'Saving Order...' : 'Save Order'} <span>{icon('arrow')}</span></button></div>
      {orderMessage && <p className="form-message" role="status">{orderMessage}</p>}
    </form>
    <div className="section-heading" style={{ marginTop: 28 }}>
      <div><span className="section-index">02</span><div><h2>Registered Orders</h2><p>{orders.length} orders saved in Google Sheets</p></div></div>
      <button className="text-button" type="button" onClick={async () => {
        setOrdersLoading(true);
        try { setOrders(await fetchBackendOrders()); }
        catch (error) { setOrderMessage(error instanceof Error ? error.message : 'Unable to refresh orders.'); }
        finally { setOrdersLoading(false); }
      }}>Refresh Orders</button>
    </div>
    <div className="table-wrap">
      <table>
        <thead><tr><th>Order ID</th><th>Order Date</th><th>Customer Name</th><th>Product Name</th><th>Part Number</th><th>Order Qty.</th><th>Material</th><th>Delivery Date</th><th>Priority</th><th>Order Status</th><th>Remarks</th></tr></thead>
        <tbody>{orders.map((order, index) => (
          <tr key={`${order['Order ID']}-${index}`}>
            <td><b>{order['Order ID'] || '—'}</b></td><td>{displayOrderDate(order['Order Date'])}</td>
            <td>{order['Customer Name'] || '—'}</td><td>{order['Product Name'] || '—'}</td>
            <td>{order['Part Number'] || '—'}</td><td>{order['Order Quantity'] || '—'}</td>
            <td>{order['Material Specification'] || '—'}</td><td>{displayOrderDate(order['Delivery Date'])}</td>
            <td>{order.Priority || '—'}</td><td>{order['Order Status'] || '—'}</td><td>{order.Remarks || '—'}</td>
          </tr>
        ))}</tbody>
      </table>
      {ordersLoading && <div className="empty-state">Loading orders...</div>}
      {!ordersLoading && orders.length === 0 && <div className="empty-state">No orders registered yet.</div>}
    </div>
  </section>
)}{managerPage === 'order-tracking' && (
  <section className="surface records-surface">
    <div className="section-heading">
      <div><span className="section-index">01</span><div><h2>Batch Tracking</h2><p>Track each batch quantity through its process and machine journey</p></div></div>
      <button className="text-button" type="button" onClick={async () => {
        setProcessJourneyLoading(true);
        try { setProcessJourneys(await fetchBackendProcessJourney()); setOrderMessage('Batch tracking refreshed.'); }
        catch (error) { setOrderMessage(error instanceof Error ? error.message : 'Unable to refresh batch tracking.'); }
        finally { setProcessJourneyLoading(false); }
      }}>Refresh Batches</button>
    </div>
    {(() => {
      const normalizedSearch = orderTrackingSearch.trim().toLowerCase();
      const batches = Array.from(new Set(processJourneys.map(plan => String(plan.Batch_ID || '').trim()).filter(Boolean)))
        .map(batchId => {
          const plans = processJourneys.filter(plan => String(plan.Batch_ID || '').trim() === batchId)
            .sort((a, b) => Number(a.Process_Sequence || 0) - Number(b.Process_Sequence || 0));
          const firstPlan = plans[0];
          const currentPlan = plans.find(plan => {
            const planned = Math.max(0, Number(plan.Planned_Qty || 0));
            const completed = Math.max(0, Number(plan.Completed_Qty || 0));
            const status = String(plan.Process_Status || '').trim().toLowerCase();
            return status !== 'completed' && (planned <= 0 || completed < planned);
          }) || null;
          const allCompleted = plans.length > 0 && plans.every(plan => {
            const planned = Math.max(0, Number(plan.Planned_Qty || 0));
            const completed = Math.max(0, Number(plan.Completed_Qty || 0));
            return String(plan.Process_Status || '').trim().toLowerCase() === 'completed' || (planned > 0 && completed >= planned);
          });
          const batchQty = Number(firstPlan?.Planned_Qty || 0);
          const currentStatus = currentPlan ? (Number(currentPlan.Completed_Qty || 0) > 0 ? 'In Progress' : 'Planned') : allCompleted ? 'Completed' : 'Planning';
          const currentStage = currentPlan ? `${currentPlan.Process_Name || `Process ${currentPlan.Process_Sequence}`} — Seq. ${currentPlan.Process_Sequence}` : allCompleted ? 'All Processes Completed' : 'Planning';
          return { batchId, plans, firstPlan, batchQty, currentPlan, allCompleted, currentStatus, currentStage };
        })
        .filter(batch => `${batch.batchId} ${batch.plans.map(p => `${p.Process_Name} ${p.Machine_ID}`).join(' ')}`.toLowerCase().includes(normalizedSearch))
        .sort((a, b) => b.batchId.localeCompare(a.batchId));
      const activeBatchId = batches.find(batch => batch.batchId === selectedTrackingOrderId)?.batchId || batches[0]?.batchId || '';
      const activeBatch = batches.find(batch => batch.batchId === activeBatchId) || null;
      const batchStages = activeBatch?.plans || [];
      const isPlanDone = (plan: ProcessJourneyRecord) => (
        String(plan.Process_Status || '').trim().toLowerCase() === 'completed' ||
        (Number(plan.Planned_Qty || 0) > 0 && Number(plan.Completed_Qty || 0) >= Number(plan.Planned_Qty || 0))
      );
      const activePlan = batchStages.find(plan => !isPlanDone(plan)) || null;
      return <>
        <div className="manager-table-tools">
          <input aria-label="Search batch tracking" placeholder="Search Batch ID, process or machine" value={orderTrackingSearch} onChange={event => {
            setOrderTrackingSearch(event.target.value);
            const query = event.target.value.trim().toLowerCase();
            const matches = Array.from(new Set(processJourneys.map(plan => String(plan.Batch_ID || '').trim()).filter(Boolean))).filter(batchId => processJourneys.filter(plan => String(plan.Batch_ID || '').trim() === batchId).some(plan => `${batchId} ${plan.Process_Name} ${plan.Machine_ID}`.toLowerCase().includes(query))); 
            if (matches.length === 1) setSelectedTrackingOrderId(matches[0]);
          }} />
          <span className="result-count">{batches.length} BATCHES</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Batch ID</th><th>Batch Qty.</th><th>Process Steps</th><th>Current Process</th><th>Current Machine</th><th>Progress</th><th>Status</th></tr></thead>
            <tbody>{batches.map(batch => {
              const completedSteps = batch.plans.filter(isPlanDone).length;
              const active = batch.currentPlan;
              return <tr key={batch.batchId} onClick={() => setSelectedTrackingOrderId(batch.batchId)} style={{ cursor: 'pointer', background: activeBatchId === batch.batchId ? '#eff6ff' : undefined }}>
                <td><b>{batch.batchId}</b></td>
                <td>{batch.batchQty.toLocaleString('en-IN')}</td>
                <td>{batch.plans.length}</td>
                <td>{batch.currentStage}</td>
                <td>{active?.Machine_ID || '—'}</td>
                <td>{completedSteps} / {batch.plans.length} steps</td>
                <td><span className="machine-status active">{batch.currentStatus}</span></td>
              </tr>;
            })}</tbody>
          </table>
          {processJourneyLoading && <div className="empty-state">Loading batch tracking...</div>}
          {!processJourneyLoading && batches.length === 0 && <div className="empty-state">No batch process plans found. Create batch process plans in Production Planning to track them here.</div>}
        </div>
        <div className="section-heading" style={{ marginTop: 28 }}>
          <div><span className="section-index">02</span><div><h2>Batch Journey</h2><p>{activeBatch ? `Progress for ${activeBatch.batchId} — Batch Quantity ${activeBatch.batchQty.toLocaleString('en-IN')}` : 'Select a batch to view its process journey.'}</p></div></div>
          <span className="result-count">{batchStages.length} PROCESS / MACHINE STEPS</span>
        </div>
        {!activeBatch || batchStages.length === 0 ? (
          <div className="empty-state">No batch process plans are available. Save process plans with Batch ID in Production Planning to see the Batch Journey here.</div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
            {batchStages.map((plan, index) => {
              const planned = Math.max(0, Number(plan.Planned_Qty || 0));
              const completed = Math.max(0, Number(plan.Completed_Qty || 0));
              const pending = Number.isFinite(Number(plan.Pending_Qty)) ? Math.max(0, Number(plan.Pending_Qty)) : Math.max(0, planned - completed);
              const complete = isPlanDone(plan);
              const active = !complete && activePlan?.Journey_ID === plan.Journey_ID;
              const status = complete ? 'Completed' : active ? (completed > 0 ? 'In Progress' : 'Pending') : String(plan.Process_Status || 'Pending');
              const percent = planned > 0 ? Math.min(100, Math.round((completed / planned) * 100)) : 0;
              const borderColor = complete ? '#bbf7d0' : active ? '#2563eb' : '#dbe3ec';
              const background = active ? '#2563eb' : complete ? '#f0fdf4' : '#fff';
              const foreground = active ? '#fff' : '#1e293b';
              return <article key={String(plan.Journey_ID || `${plan.Batch_ID}-${plan.Process_Sequence}-${index}`)} style={{ border: `1px solid ${borderColor}`, borderRadius: 10, padding: 14, background, color: foreground, minWidth: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                  <span style={{ fontSize: 11, color: active ? '#dbeafe' : '#64748b' }}>STEP {String(Number(plan.Process_Sequence || index + 1)).padStart(2, '0')}</span>
                  <span style={{ fontSize: 11, fontWeight: 600, color: active ? '#fff' : complete ? '#15803d' : '#64748b' }}>{status}</span>
                </div>
                <strong style={{ display: 'block', fontSize: 14 }}>{plan.Process_Name || 'Process'}</strong>
                <div style={{ marginTop: 7, fontSize: 12, color: active ? '#dbeafe' : '#64748b' }}>Machine: <b style={{ color: foreground }}>{plan.Machine_ID || 'Not assigned'}</b></div>
                <div style={{ marginTop: 5, fontSize: 12, color: active ? '#dbeafe' : '#64748b' }}>Batch ID: {plan.Batch_ID || activeBatch.batchId}</div>
                <div style={{ marginTop: 12, fontSize: 12, color: active ? '#dbeafe' : '#64748b' }}>Completed: <b style={{ color: foreground }}>{completed.toLocaleString('en-IN')} / {planned.toLocaleString('en-IN')}</b></div>
                <div style={{ height: 6, background: active ? 'rgba(255,255,255,.25)' : '#e2e8f0', borderRadius: 99, overflow: 'hidden', marginTop: 7 }}>
                  <div style={{ width: `${percent}%`, height: '100%', background: active ? '#fff' : complete ? '#16a34a' : '#64748b', borderRadius: 99 }} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 8, fontSize: 11, color: active ? '#dbeafe' : '#64748b' }}>
                  <span>{percent}% complete</span><span>{pending.toLocaleString('en-IN')} pending</span>
                </div>
              </article>;
            })}
          </div>
        )}
      </>;
    })()}
  </section>
)}
{managerPage === 'production-planning' && (
  <section className="surface records-surface">
    <div className="section-heading">
      <div><span className="section-index">02</span><div><h2>Production Planning</h2><p>Create process plans by batch, machine and quantity</p></div></div>
      <button className="text-button" type="button" onClick={async () => {
        setProcessJourneyLoading(true);
        try { setProcessJourneys(await fetchBackendProcessJourney()); setProcessJourneyMessage('Production plans refreshed.'); }
        catch (error) { setProcessJourneyMessage(error instanceof Error ? error.message : 'Unable to refresh plans.'); }
        finally { setProcessJourneyLoading(false); }
      }}>Refresh Plans</button>
    </div>
    <form className="entry-form" onSubmit={saveProductionPlan}>
      <div className="form-grid">
        <Field label="Planning Date"><input type="date" value={planningDate} onChange={(event) => setPlanningDate(event.target.value)} required /></Field>
        <Field label="Process"><select value={planningProcess} onChange={(event) => { setPlanningProcess(event.target.value); setPlanningBatchId(''); setPlanningQty(''); }}>
          {['Turning', 'Gear Hobbing', 'Gear Shaping', 'Heat Treatment', 'Grinding', 'Quality Inspection', 'Packing'].map((process) => <option key={process} value={process}>{process}</option>)}
        </select></Field>
        <Field label="Machine"><input list="planning-machine-name-options" value={planningMachineSearch} placeholder="Search machine name" onChange={(event) => { const value = event.target.value; const match = activeMachines.find((machine) => machine.name.toLowerCase() === value.trim().toLowerCase() || (machine.displayName || '').toLowerCase() === value.trim().toLowerCase()); setPlanningMachineSearch(value); setPlanningMachineId(match?.id || ''); }} /><datalist id="planning-machine-name-options">{activeMachines.map((machine) => <option key={machine.id} value={machine.name} />)}</datalist></Field>
        <Field label="Machine Number"><input value={selectedPlanningMachine?.machineNumber || ''} readOnly placeholder="Auto-filled from machine" /></Field>
        <Field label="Part Number"><input value={selectedPlanningMachine?.serialNumber || ''} readOnly placeholder="Auto-filled from machine" /></Field>
        {Number(planningSequence) > 1 && <Field label="Batch ID"><select value={planningBatchId} onChange={(event) => { setPlanningBatchId(event.target.value); const prev = processJourneys.find((plan) => String(plan.Batch_ID || '') === event.target.value && Number(plan.Process_Sequence) === Number(planningSequence) - 1); setPlanningQty(prev ? String(prev.Completed_Qty || 0) : ''); }} required><option value="">Select previous process batch</option>{planningBatchOptions.map((batch) => <option key={batch} value={batch}>{batch}</option>)}</select></Field>}
        <Field label="Automatic Sequence"><input type="number" value={planningSequence} readOnly aria-readonly="true" /></Field>
        <Field label="Batch Quantity"><input type="number" min="1" step="1" value={planningQty} onChange={(event) => setPlanningQty(event.target.value)} placeholder={Number(planningSequence) === 1 ? 'Enter batch quantity' : 'Previous process completed quantity'} required /><small>{Number(planningSequence) > 1 && planningBatchId ? `Previous process completed: ${planningQtySuggested || '0'}` : 'Enter quantity for this batch.'}</small></Field>
      </div>
      <div className="form-actions"><button className="primary-button" type="submit" disabled={processJourneySaving}>{processJourneySaving ? 'Saving Plan…' : 'Save Production Plan'}</button></div>
    </form>
    {processJourneyMessage && <p className="form-message" role="status">{processJourneyMessage}</p>}
    <div className="section-heading" style={{ marginTop: 28 }}>
      <div><span className="section-index">03</span><div><h2>Production Progress Update</h2><p>Update cumulative completed quantity for an existing process plan</p></div></div>
    </div>
    <form className="entry-form" onSubmit={saveProductionProgress}>
      <div className="form-grid">
        <Field label="Saved Process Plan">
          <select value={progressJourneyId} onChange={(event) => {
            const nextId = event.target.value;
            setProgressJourneyId(nextId);
            const selected = processJourneys.find((plan) => String(plan.Journey_ID) === nextId);
            setProgressCompletedQty(selected ? String(selected.Completed_Qty ?? 0) : '');
          }} required>
            <option value="">Select process plan</option>
            {processJourneys.map((plan, index) => <option key={plan.Journey_ID || index} value={String(plan.Journey_ID)}>
              {plan.Journey_ID} — {plan.Batch_ID || 'Batch unavailable'} — {plan.Process_Name} (planned {plan.Planned_Qty}, completed {plan.Completed_Qty ?? 0})
            </option>)}
          </select>
        </Field>
        <Field label="Completed Quantity (cumulative)">
          <input type="number" min="0" step="1" value={progressCompletedQty} onChange={(event) => setProgressCompletedQty(event.target.value)} placeholder="Enter total completed quantity" required />
        </Field>
      </div>
      {progressJourneyId && (() => {
        const selected = processJourneys.find((plan) => String(plan.Journey_ID) === progressJourneyId);
        const planned = selected ? Number(selected.Planned_Qty) : 0;
        const completed = Number(progressCompletedQty || 0);
        return <p className="form-message">Pending after update: {Math.max(0, planned - completed)}</p>;
      })()}
      <div className="form-actions">
        <button className="primary-button" type="submit" disabled={progressSaving || processJourneys.length === 0}>
          {progressSaving ? 'Saving Progress…' : 'Save Progress Update'}
        </button>
      </div>
    </form>
    <div className="section-heading" style={{ marginTop: 28 }}>
      <div><span className="section-index">03</span><div><h2>Saved Process Plans</h2><p>Batch-wise process sequence and quantities returned from Google Sheets</p></div></div>
    </div>
    <div className="table-wrap">
      <table>
        <thead><tr><th>Journey ID</th><th>Batch ID</th><th>Sequence</th><th>Process</th><th>Machine</th><th>Planned Date</th><th>Batch Qty</th><th>Completed</th><th>Pending</th><th>Status</th></tr></thead>
        <tbody>{processJourneys.map((plan, index) => <tr key={plan.Journey_ID || `${plan.Batch_ID}-${plan.Process_Sequence}-${index}`}>
          <td>{plan.Journey_ID || '—'}</td><td><b>{plan.Batch_ID || '—'}</b></td><td>{plan.Process_Sequence ?? '—'}</td><td>{plan.Process_Name || '—'}</td><td>{plan.Machine_ID || '—'}</td><td>{displayOrderDate(plan.Planned_Date || plan.Plan_Date || plan.Created_Date || '')}</td><td>{plan.Planned_Qty ?? 0}</td><td>{plan.Completed_Qty ?? 0}</td><td>{plan.Pending_Qty ?? 0}</td><td><span className="machine-status">{plan.Process_Status || 'Planned'}</span></td>
        </tr>)}</tbody>
      </table>
      {processJourneyLoading && <div className="empty-state">Loading production plans...</div>}
      {!processJourneyLoading && processJourneys.length === 0 && <div className="empty-state">No production plans saved yet. Create the first plan above.</div>}
    </div>
  </section>
)}
</>}
{managerPage === 'phase3-capacity' && <Phase3CapacityWorkspace role={role} email={email} orders={orders} />}
<div className={`manager-machine-page${managerPage === 'machine-management' ? '' : ' is-hidden'}`}><ManagerMachineSetup machines={machines} setMachines={setMachines} targets={targets} setTargets={setTargets} machineSyncState={machineSyncState} setMachineSyncState={setMachineSyncState} /></div>




    <footer className="dashboard-footer">KINETIC GEARS · NAGPUR <span>PRODUCTION MONITORING SYSTEM</span><span className="local-note">{machineSyncState === 'loaded' ? 'Machine Master list loaded from Google Sheets.' : machineSyncState === 'loading' ? 'Loading Machine Master from Google Sheets.' : 'Machine Master could not be confirmed from Google Sheets; local demo data may be shown.'} Machine targets persist in this browser; production entries are also sent to the configured endpoint.</span></footer></main></div>



}








function parseMachineCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) { const ch = text[i]; if (ch === '"') { if (quoted && text[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted; } else if (ch === ',' && !quoted) { row.push(cell); cell = ''; } else if ((ch === '\n' || ch === '\r') && !quoted) { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(v => v.trim())) rows.push(row); row = []; } else cell += ch; }
  row.push(cell); if (row.some(v => v.trim())) rows.push(row); return rows;
}
function Field({ label, children, wide = false }: { label: string; children: React.ReactNode; wide?: boolean }) { return <label className={`field${wide ? ' field-wide' : ''}`}><span>{label}</span>{children}</label> }



function ManagerMachineSetup({ machines, setMachines, targets, setTargets, machineSyncState, setMachineSyncState }: { machines: Machine[]; setMachines: React.Dispatch<React.SetStateAction<Machine[]>>; targets: MachineTarget[]; setTargets: React.Dispatch<React.SetStateAction<MachineTarget[]>>; machineSyncState: 'loading' | 'loaded' | 'error'; setMachineSyncState: React.Dispatch<React.SetStateAction<'loading' | 'loaded' | 'error'>> }) {



// @ts-ignore -- retained to preserve existing project structure; currently unused.
  const [targetDate, setTargetDate] = useState(todayDate())

  const [assignedSupervisor, setAssignedSupervisor] = useState('')



// @ts-ignore -- retained to preserve existing project structure; currently unused.
  const [targetMachine, setTargetMachine] = useState('')



  const [targetQuantity, setTargetQuantity] = useState('')



  const [editingTarget, setEditingTarget] = useState<string | null>(null)



  const [machineForm, setMachineForm] = useState<Machine>({ id: '', name: '', type: '', status: 'Active', remarks: '', displayName: '', machineNumber: '', serialNumber: '', manufacturingDate: '' })



  const [editingMachine, setEditingMachine] = useState<string | null>(null)



  const [machineSearch, setMachineSearch] = useState('')



  const [statusFilter, setStatusFilter] = useState('All statuses')



// @ts-ignore -- retained to preserve existing project structure; currently unused.
  const [targetSearch, setTargetSearch] = useState('')



// @ts-ignore -- retained to preserve existing project structure; currently unused.
  const [targetFilterDate, setTargetFilterDate] = useState('')



// @ts-ignore -- retained to preserve existing project structure; currently unused.
  const filteredTargets = targets.filter((target) => (!targetFilterDate || target.date === targetFilterDate) && (!targetSearch || `${target.date} ${target.machineId}`.toLowerCase().includes(targetSearch.toLowerCase())))



  const filteredMachines = machines.filter((machine) => (statusFilter === 'All statuses' || machine.status === statusFilter) && `${machine.id} ${machine.name} ${machine.type} ${machine.remarks}`.toLowerCase().includes(machineSearch.toLowerCase()))







// @ts-ignore -- retained to preserve existing project structure; currently unused.
  async function saveTarget(event: React.FormEvent<HTMLFormElement>) {



    event.preventDefault()







    const quantity = Number(targetQuantity)







    if (!targetMachine || !targetDate || !Number.isFinite(quantity) || quantity < 0) {



      window.alert('Please enter a valid date, machine and target quantity.')



      return



    }







    // Editing existing targets is not supported by the current backend route.



    if (editingTarget) {



      window.alert('Backend update support is not configured yet. Please add a new target for now.')



      return



    }







    const payload = {



      action: 'saveMachineTarget',



      Target_Date: targetDate,

      Assigned_Supervisor_Email: assignedSupervisor,



      Machine_ID: targetMachine,



      Target_Qty: quantity,



      Remarks: '',



      Created_By: 'Manager'



    }







    try {



      const response = await fetch(API_URL, {



        method: 'POST',



        headers: {



          'Content-Type': 'text/plain;charset=utf-8'



        },



        body: JSON.stringify(payload)



      })







      if (!response.ok) {



        throw new Error(`Server returned HTTP ${response.status}`)



      }







      const result = await response.json()







      if (result.success !== true) {



        throw new Error(result.message || 'Backend did not confirm the target save.')



      }







      const savedTarget: MachineTarget = {



        id: result.targetId,



        date: targetDate,

        assignedSupervisor,



        machineId: targetMachine,



        quantity,



        unit: 'Nos'



      }







      setTargets(current => [savedTarget, ...current])



      setEditingTarget(null)

      setTargetQuantity('')

      setAssignedSupervisor('')







      window.alert('Machine target saved successfully.')







    } catch (error) {



      const message = error instanceof Error ? error.message : 'Unknown error'



      window.alert(`Unable to save machine target: ${message}`)



    }



  }















  function clearMachineForm() { setMachineForm({ id: '', name: '', type: '', status: 'Active', remarks: '', displayName: '', machineNumber: '', serialNumber: '', manufacturingDate: '' }); setEditingMachine(null) }



  async function deleteMachineRecord(machine: Machine) {
    const machineNumber = (machine.machineNumber || '').trim();
    if (!machineNumber) { window.alert('Machine Number is missing. Cannot delete this record.'); return; }
    if (!window.confirm(`Delete machine ${machine.displayName || machine.name} (${machineNumber}) from Google Sheets?`)) return;
    try {
      const response = await fetch(SUPERVISOR_API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'deleteMachine', Machine_Number: machineNumber }) });
      const raw = await response.text();
      let result: Record<string, unknown>;
      try { result = JSON.parse(raw) as Record<string, unknown>; } catch { throw new Error(raw.trim() || `Server returned HTTP ${response.status}.`); }
      if (!response.ok || result.success !== true) throw new Error(String(result.error || result.message || `Delete failed (HTTP ${response.status}).`));
      const refreshed = await fetchBackendMachines();
      setMachines(refreshed);
      setMachineSyncState('loaded');
      setTargets(current => current.filter(target => target.machineId !== machine.id));
      if (editingMachine === machine.id) clearMachineForm();
      window.alert('Machine deleted successfully from Google Sheets.');
    } catch (error) {
      window.alert(`Unable to delete machine: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async function saveMachine(event: React.FormEvent<HTMLFormElement>) {



    event.preventDefault()



    const record = { ...machineForm, id: editingMachine || (machineForm.machineNumber || '').trim().replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toUpperCase(), name: machineForm.name.trim(), displayName: (machineForm.displayName || machineForm.name).trim(), machineNumber: (machineForm.machineNumber || '').trim(), serialNumber: (machineForm.serialNumber || '').trim(), manufacturingDate: (machineForm.manufacturingDate || '').trim(), remarks: machineForm.remarks.trim() }



    if (!record.machineNumber || !record.name) { window.alert('Enter Machine Name and Machine Number.'); return }



    if (machines.some((machine) => (machine.machineNumber || '').toLowerCase() === record.machineNumber.toLowerCase() && machine.id !== editingMachine)) { window.alert('A machine with this Machine Number already exists.'); return }



    try {

      const response = await fetch(`${SUPERVISOR_API_URL}?action=saveMachine`, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'saveMachine', Machine_ID: record.id, Machine_Name: record.name, Display_Name: record.displayName, Machine_Number: record.machineNumber, Part_Number: record.serialNumber, Manufacturing_Date: record.manufacturingDate, Department: record.type, Active_Status: record.status, Remarks: record.remarks }) })

      const responseBody = await response.text()

      let result: Record<string, unknown>

      try {

        const parsed: unknown = JSON.parse(responseBody)

        if (!parsed || typeof parsed !== 'object') throw new Error('Invalid response')

        result = parsed as Record<string, unknown>

      } catch {

        const detail = responseBody.trim() || `Server returned HTTP ${response.status} without an error message.`

        throw new Error(detail)

      }

      if (!response.ok || result.success !== true) {

        const backendError = result.error ?? result.errorMessage ?? result.message

        throw new Error(typeof backendError === 'string' && backendError.trim() ? backendError : `Server returned HTTP ${response.status} without an error message.`)

      }

      setMachines((current) => editingMachine ? current.map((machine) => machine.id === editingMachine ? record : machine) : [...current, record])

      clearMachineForm()

      try {

        const refreshedMachines = await fetchBackendMachines()

        setMachines(refreshedMachines)

        setMachineSyncState('loaded')

        window.alert('Machine saved successfully to Google Sheets.')

      } catch (refreshError) {

        setMachineSyncState('error')

        const detail = refreshError instanceof Error ? refreshError.message : 'Unknown error'

        window.alert(`Machine was saved to Google Sheets, but the list could not be refreshed: ${detail}`)

      }

    } catch (error) {

      const message = error instanceof Error ? error.message : 'Unknown error'

      window.alert(`Unable to save machine to Google Sheets: ${message}`)

    }



  }



  async function importMachineCsv(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; if (!file) return;
    try {
      const lines = parseMachineCsv(await file.text());
      if (lines.length < 2) throw new Error('CSV must contain a header and at least one machine row.');
      const headers = lines[0].map(h => h.trim().toLowerCase().replace(/[^a-z0-9]/g, ''));
      const find = (...names: string[]) => headers.findIndex(h => names.includes(h));
      const nameCol = find('machinename', 'name');
      const displayCol = find('displayname');
      const numberCol = find('machinenumber', 'machinecode');
      const partCol = find('partnumber', 'machineserialnumber', 'serialnumber', 'machinesrno', 'srno');
      const dateCol = find('manufacturingdate', 'mfgdate');
      const typeCol = find('machinetype', 'department', 'type');
      const statusCol = find('status', 'activestatus');
      const remarksCol = find('remarks', 'remark');
      if (nameCol < 0 || numberCol < 0) throw new Error('CSV headers must include Machine Name and Machine Number.');
      const imported = lines.slice(1).map(cells => {
        const name = (cells[nameCol] || '').trim();
        const number = (cells[numberCol] || '').trim();
        if (!name || !number) return null;
        return {
          Machine_Name: name,
          Display_Name: displayCol >= 0 ? (cells[displayCol] || '').trim() : name,
          Machine_Number: number,
          Part_Number: partCol >= 0 ? (cells[partCol] || '').trim() : '',
          Manufacturing_Date: dateCol >= 0 ? (cells[dateCol] || '').trim() : '',
          Machine_Type: typeCol >= 0 ? (cells[typeCol] || '').trim() : name,
          Status: statusCol >= 0 ? (cells[statusCol] || '').trim() || 'Active' : 'Active',
          Remarks: remarksCol >= 0 ? (cells[remarksCol] || '').trim() : '',
        };
      }).filter(Boolean) as Array<Record<string, string>>;
      if (!imported.length) throw new Error('No valid machine rows found.');
      const response = await fetch(SUPERVISOR_API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'importMachines', machines: imported }) });
      const raw = await response.text();
      let result: { success?: boolean; imported?: number; skipped?: Array<{number?: string; reason?: string}>; errors?: Array<{row?: number; error?: string}>; error?: string; message?: string };
      try { result = JSON.parse(raw); } catch { throw new Error(`Import endpoint returned an unreadable response (HTTP ${response.status}): ${raw.slice(0, 250)}`); }
      if (!response.ok || result.success !== true) {
        const details = (result.errors || []).map(e => `Row ${e.row ?? '?'}: ${e.error || 'Error'}`).join('; ');
        throw new Error(result.error || result.message || details || `Import failed (HTTP ${response.status}).`);
      }
      const refreshed = await fetchBackendMachines(); setMachines(refreshed); setMachineSyncState('loaded');
      window.alert(`Import complete. Added: ${result.imported ?? 0}, Skipped: ${result.skipped?.length ?? 0}, Errors: ${result.errors?.length ?? 0}.`);
    } catch (error) { window.alert(error instanceof Error ? error.message : 'Unable to import machine CSV.'); }
    finally { event.target.value = ''; }
  }


  return <div className="manager-machine-setup">



    <section className="manager-master-title"><div><span className="section-index">03</span><div><h2>Machine Master</h2><p>Manage the machines available for production planning</p></div></div><span className="draft-label">{machineSyncState === 'loaded' ? 'GOOGLE SHEETS' : machineSyncState === 'loading' ? 'LOADING SHEETS' : 'SHEETS UNAVAILABLE · LOCAL DATA'}</span></section>



    <section className="surface manager-config-card"><div className="section-heading"><div><span className="section-index">A</span><div><h2>{editingMachine ? 'Edit Machine' : 'Add New Machine'}</h2><p>Enter machine details</p></div></div><label className="secondary-button" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 0, cursor: 'pointer' }}>↥ Import CSV (Excel)<input type="file" accept=".csv,text/csv" onChange={importMachineCsv} style={{ display: 'none' }} /></label></div>



      <form className="entry-form" onSubmit={saveMachine}><div className="form-grid"><Field label="Machine Name"><input value={machineForm.name} onChange={(event) => setMachineForm({ ...machineForm, name: event.target.value })} placeholder="CNC, VMC, LATHE" required /></Field><Field label="Display Name"><input value={machineForm.displayName || ''} onChange={(event) => setMachineForm({ ...machineForm, displayName: event.target.value })} placeholder="CNC/01" /></Field><Field label="Machine Number"><input value={machineForm.machineNumber || ''} onChange={(event) => setMachineForm({ ...machineForm, machineNumber: event.target.value })} placeholder="KG/CNC/01" /></Field><Field label="Part Number"><input value={machineForm.serialNumber || ''} onChange={(event) => setMachineForm({ ...machineForm, serialNumber: event.target.value })} placeholder="Part number" /></Field><Field label="Manufacturing Date"><input value={machineForm.manufacturingDate || ''} onChange={(event) => setMachineForm({ ...machineForm, manufacturingDate: event.target.value })} placeholder="DD-MM-YYYY or year" /></Field><Field label="Machine Type"><select value={machineForm.type} onChange={(event) => setMachineForm({ ...machineForm, type: event.target.value })} required><option value="">Select type</option>{['CNC Turning', 'Gear Hobbing', 'Gear Shaping', 'Gear Grinding', 'Machining', 'Drilling', 'Heat Treatment', 'Quality Inspection', 'CNC', 'Lathe', 'Milling', 'Grinding', 'Other'].map((type) => <option key={type}>{type}</option>)}</select></Field><Field label="Status"><select value={machineForm.status} onChange={(event) => setMachineForm({ ...machineForm, status: event.target.value as Machine['status'] })}><option>Active</option><option>Maintenance</option><option>Inactive</option></select></Field><Field label="Remarks" wide><input value={machineForm.remarks} onChange={(event) => setMachineForm({ ...machineForm, remarks: event.target.value })} placeholder="Optional remarks" /></Field></div><div className="form-actions machine-form-actions"><span>{machineSyncState === 'loaded' ? 'Machine Master list is loaded from Google Sheets.' : machineSyncState === 'loading' ? 'Loading Machine Master from Google Sheets...' : 'Google Sheets unavailable; displayed machines may be browser demo data.'}</span><div><button className="secondary-button" type="button" onClick={clearMachineForm}>Clear</button><button className="primary-button save-button" type="submit">{editingMachine ? 'Update Machine' : 'Add Machine'}</button></div></div></form>



    </section>



    <section className="surface manager-config-card"><div className="section-heading"><div><span className="section-index">B</span><div><h2>Machine List</h2><p>{filteredMachines.length} machines</p></div></div></div><div className="manager-table-tools"><input aria-label="Search machines" placeholder="Search machine name, display name, machine number, part number" value={machineSearch} onChange={(event) => setMachineSearch(event.target.value)} /><label>Status<select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}><option>All statuses</option><option>Active</option><option>Maintenance</option><option>Inactive</option></select></label></div><div className="table-wrap"><table><thead><tr><th>Machine Name</th><th>Display Name</th><th>Machine Number</th><th>Part Number</th><th>Mfg. Date</th><th>Machine Type</th><th>Status</th><th>Remarks</th><th>Actions</th></tr></thead><tbody>{filteredMachines.map((machine) => <tr key={machine.id}><td>{machine.name}</td><td>{machine.displayName || '—'}</td><td>{machine.machineNumber || '—'}</td><td>{machine.serialNumber || '—'}</td><td>{machine.manufacturingDate || '—'}</td><td>{machine.type}</td><td><span className={`machine-status ${machine.status.toLowerCase()}`}>{machine.status}</span></td><td>{machine.remarks || '—'}</td><td className="table-actions"><button type="button" onClick={() => { setEditingMachine(machine.id); setMachineForm(machine) }}>Edit</button><button type="button" className="danger-action" onClick={() => deleteMachineRecord(machine)}>Delete</button></td></tr>)}</tbody></table>{filteredMachines.length === 0 && <div className="empty-state">No saved machines match the selected filters.</div>}</div></section>



  </div>



}





export default App
