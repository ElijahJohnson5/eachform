/**
 * Synthetic data and scripted Studio responses for the FieldOps concept demo. FieldOps, its
 * customers and every record here are fictional. Nothing is generated: each scenario's request,
 * Studio's reply and the publish outcome are fixed text. The scenarios follow what the real
 * Studio built, routed to review or refused in the M5′ rehearsal (docs/m5/rehearsal/report.md),
 * so the demo shows nothing today's primitives can't express.
 */

export type ScenarioId = 'equipment' | 'issues' | 'compliance';

/** Where the scripted Studio flow is: a draft, mid-publish, or (simulated) published. */
export type Stage = 'preview' | 'publishing' | 'published';

export interface OutlineGroup {
  readonly heading: string;
  readonly items: readonly string[];
}

/**
 * What the provider's publish policy decides for this change: it goes live at once, or it waits
 * for the provider's review. The reason is how Studio says it, in the admin's terms.
 */
export interface PolicyOutcome {
  readonly kind: 'live' | 'review';
  readonly reason: string;
}

export interface Scenario {
  readonly id: ScenarioId;
  readonly tab: string;
  readonly tenant: string;
  readonly requester: string;
  readonly request: string;
  /** What the assistant settled before drafting, in the customer's words. */
  readonly clarification: string;
  readonly outline: readonly OutlineGroup[];
  /** Part of the request Studio can't build, said the way Studio says it. */
  readonly declined?: string;
  /** Host capabilities the provider exposed that this feature uses. */
  readonly capabilities: readonly string[];
  /** Navigation entry the feature adds, or null when it lives on an existing page. */
  readonly navItem: string | null;
  readonly activeNav: string;
  readonly audience: string;
  readonly policy: PolicyOutcome;
}

export const DEMO_TODAY = '2026-12-03';

export const scenarios: readonly Scenario[] = [
  {
    id: 'equipment',
    tab: 'Equipment tracker',
    tenant: 'Northwind HVAC',
    requester: 'Jordan, operations lead',
    request:
      'Add an equipment tracker with serial numbers, service dates and the jobs each unit was serviced on.',
    clarification:
      'Who keeps the records? You said dispatchers do, so dispatchers and admins edit and supervisors can only view.',
    outline: [
      {
        heading: 'Pages',
        items: ['Equipment list and detail, in FieldOps’s navigation'],
      },
      {
        heading: 'Data',
        items: [
          'Equipment records: serial, model, site, service dates, notes',
          'Links to FieldOps jobs, shown only when the viewer can open that job',
        ],
      },
      {
        heading: 'Access',
        items: ['Dispatchers and admins edit', 'Supervisors view'],
      },
    ],
    capabilities: ['jobs.list (read)', 'Feature records'],
    navItem: 'Equipment',
    activeNav: 'Equipment',
    audience: "Northwind's dispatchers and supervisors",
    policy: {
      kind: 'live',
      reason: 'FieldOps’s rules let this change go live right away.',
    },
  },
  {
    id: 'issues',
    tab: 'Issue board',
    tenant: 'Harbor Electric',
    requester: 'Mei, service manager',
    request:
      'Track customer issues against jobs on a board from open to resolved, with how many are open and how many are urgent.',
    clarification:
      'Who can close an issue? You said only supervisors, so anyone can start work on a card, but only supervisors can move it to Resolved.',
    outline: [
      {
        heading: 'Pages',
        items: ['Issue board, grouped by status, in FieldOps’s navigation'],
      },
      {
        heading: 'Data',
        items: ['Issues: job, summary, priority (a choice), status'],
      },
      {
        heading: 'Moves',
        items: [
          'Open → In progress: anyone who can open the page',
          'In progress → Resolved: supervisors',
        ],
      },
      {
        heading: 'At a glance',
        items: ['Open issues', 'Urgent and not resolved'],
      },
    ],
    capabilities: ['jobs.list (read)', 'Feature records'],
    navItem: 'Issues',
    activeNav: 'Issues',
    audience: "Harbor's supervisors and dispatchers",
    policy: {
      kind: 'review',
      reason:
        'Moving cards changes records in a way FieldOps’s rules don’t cover, so FieldOps reviews this change before it goes live.',
    },
  },
  {
    id: 'compliance',
    tab: 'Installation compliance',
    tenant: 'Ridgeline Solar',
    requester: 'Amara, head of installs',
    request:
      'Require an inspection checklist and three verified photos before commercial jobs can be completed.',
    clarification:
      'I’ve drafted a list of commercial jobs still waiting for an inspection, and a checklist that records the inspection in FieldOps itself.',
    outline: [
      {
        heading: 'Pages',
        items: ['Inspections: commercial jobs waiting for one, and the checklist'],
      },
      {
        heading: 'Uses a FieldOps action',
        items: ['Recording an inspection on the job, with FieldOps’s own checks'],
      },
    ],
    declined:
      'Studio can’t add rules that block an action in the app yet, so completing a job works as it does today. Ask FieldOps to add this rule for you.',
    capabilities: ['jobs.list (read)', 'jobs.get (read)', 'jobs.recordInspection (action)'],
    navItem: 'Inspections',
    activeNav: 'Inspections',
    audience: "Ridgeline's supervisors",
    policy: {
      kind: 'review',
      reason:
        'Recording an inspection calls a FieldOps action that isn’t on its no-review list, so FieldOps reviews this change before it goes live.',
    },
  },
];

export interface EquipmentRecord {
  readonly id: string;
  readonly serial: string;
  readonly model: string;
  readonly site: string;
  readonly lastService: string;
  readonly nextService: string;
  readonly notes: string;
  readonly jobs: readonly { readonly id: string; readonly title: string }[];
}

export const equipment: readonly EquipmentRecord[] = [
  {
    id: 'eq-1',
    serial: 'RTU-4410',
    model: 'Carrier 48FC rooftop unit',
    site: 'Lakeview Clinic',
    lastService: '2026-06-12',
    nextService: '2026-12-12',
    notes: 'Economizer actuator replaced in June.',
    jobs: [
      { id: 'J-1187', title: 'Semiannual service' },
      { id: 'J-0954', title: 'Economizer repair' },
    ],
  },
  {
    id: 'eq-2',
    serial: 'CH-2093',
    model: 'Trane CGAM chiller',
    site: 'Pier 9 Offices',
    lastService: '2026-07-28',
    nextService: '2027-01-28',
    notes: '',
    jobs: [{ id: 'J-1162', title: 'Seasonal startup' }],
  },
  {
    id: 'eq-3',
    serial: 'RTU-4417',
    model: 'Lennox LGH rooftop unit',
    site: 'Mercer Library',
    lastService: '2026-05-03',
    nextService: '2026-11-30',
    notes: 'Access through the east stairwell only.',
    jobs: [],
  },
  {
    id: 'eq-4',
    serial: 'AHU-0331',
    model: 'Daikin Vision air handler',
    site: 'Lakeview Clinic',
    lastService: '2026-08-19',
    nextService: '2027-02-19',
    notes: '',
    jobs: [{ id: 'J-1201', title: 'Filter and belt change' }],
  },
  {
    id: 'eq-5',
    serial: 'RTU-4425',
    model: 'Carrier 48FC rooftop unit',
    site: 'Ashby Foods',
    lastService: '2026-06-30',
    nextService: '2026-12-30',
    notes: 'Refrigerant charge checked; no leaks found.',
    jobs: [{ id: 'J-1144', title: 'Cooling complaint' }],
  },
];

export type IssueStatus = 'open' | 'progress' | 'resolved';

export const ISSUE_COLUMNS: readonly { readonly id: IssueStatus; readonly label: string }[] = [
  { id: 'open', label: 'Open' },
  { id: 'progress', label: 'In progress' },
  { id: 'resolved', label: 'Resolved' },
];

export type IssueRole = 'supervisor' | 'dispatcher';

export interface Issue {
  readonly id: string;
  readonly job: string;
  readonly summary: string;
  readonly urgent: boolean;
  readonly status: IssueStatus;
}

export const issues: readonly Issue[] = [
  {
    id: 'is-1',
    job: 'J-3310',
    summary: 'Breaker trips when the dryer runs',
    urgent: true,
    status: 'open',
  },
  {
    id: 'is-2',
    job: 'J-3314',
    summary: 'Charger bay 3 shows a ground fault',
    urgent: true,
    status: 'progress',
  },
  {
    id: 'is-3',
    job: 'J-3292',
    summary: 'Cover plate left off in the garage',
    urgent: false,
    status: 'open',
  },
  {
    id: 'is-4',
    job: 'J-3321',
    summary: 'Meter base needs a new seal',
    urgent: false,
    status: 'progress',
  },
  {
    id: 'is-5',
    job: 'J-3288',
    summary: 'Outdoor outlet cover cracked',
    urgent: false,
    status: 'resolved',
  },
];

/**
 * The board's granted moves, deterministic: anyone who can open the page starts work on an open
 * issue; only a supervisor resolves one. A card offers exactly the moves its viewer is granted,
 * and the host would refuse any other.
 */
export function allowedMoves(status: IssueStatus, role: IssueRole): IssueStatus[] {
  if (status === 'open') return ['progress'];
  if (status === 'progress' && role === 'supervisor') return ['resolved'];
  return [];
}

export interface InspectionJob {
  readonly id: string;
  readonly title: string;
  readonly customer: string;
  /** Verified by FieldOps itself; the feature only reads the count. */
  readonly verifiedPhotos: number;
}

export const inspectionJobs: readonly InspectionJob[] = [
  {
    id: 'J-2207',
    title: 'Rooftop array, 48 panels',
    customer: 'Cedar Point Storage',
    verifiedPhotos: 2,
  },
  { id: 'J-2211', title: 'Carport array, 36 panels', customer: 'Alder Medical', verifiedPhotos: 3 },
  { id: 'J-2215', title: 'Ground mount, 120 panels', customer: 'Wexford Farms', verifiedPhotos: 4 },
];

export const INSPECTION_CHECKLIST = [
  { key: 'panels', label: 'Panels secured' },
  { key: 'wiring', label: 'Wiring checked' },
  { key: 'labels', label: 'Labels applied' },
] as const;

export type ChecklistKey = (typeof INSPECTION_CHECKLIST)[number]['key'];

/** Days from the demo's fixed "today" to an ISO date (negative when overdue). */
export function daysFromToday(isoDate: string): number {
  const day = 24 * 60 * 60 * 1000;
  return Math.round(
    (Date.parse(`${isoDate}T00:00:00Z`) - Date.parse(`${DEMO_TODAY}T00:00:00Z`)) / day,
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Dec 12, 2026" from an ISO date, without depending on the visitor's locale or time zone. */
export function formatDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) return isoDate;
  return `${MONTHS[month - 1] ?? ''} ${day}, ${year}`;
}
