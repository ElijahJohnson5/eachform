/**
 * Synthetic data and scripted Studio responses for the FieldOps concept demo. FieldOps, its
 * customers and every record here are fictional. Nothing is generated: each scenario's request
 * and proposed outline are fixed text.
 */

export type ScenarioId = 'equipment' | 'compliance' | 'team';

/** Where the scripted Studio flow is: previewing, mid-publish, or (simulated) published. */
export type Stage = 'preview' | 'publishing' | 'published';

export interface OutlineGroup {
  readonly heading: string;
  readonly items: readonly string[];
}

export interface Scenario {
  readonly id: ScenarioId;
  readonly tab: string;
  readonly tenant: string;
  readonly requester: string;
  readonly request: string;
  /** What the assistant settled before proposing, in the customer's words. */
  readonly clarification: string;
  readonly outline: readonly OutlineGroup[];
  /** Host capabilities the provider exposed that this feature uses. */
  readonly capabilities: readonly string[];
  /** Navigation entry the feature adds, or null when it lives on an existing page. */
  readonly navItem: string | null;
  readonly activeNav: string;
  readonly audience: string;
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
      'Should technicians be able to edit equipment? You said dispatchers keep the records, so technicians get read-only access.',
    outline: [
      {
        heading: 'Pages',
        items: ['Equipment list and detail, in the main navigation'],
      },
      {
        heading: 'Data',
        items: [
          'Equipment records: serial, model, site, last and next service, notes',
          'Links to FieldOps jobs, shown only when the viewer can see that job',
        ],
      },
      {
        heading: 'Access',
        items: ['Dispatchers and admins edit', 'Technicians view'],
      },
    ],
    capabilities: ['jobs.list (read)', 'sites.list (read)', 'Feature records'],
    navItem: 'Equipment',
    activeNav: 'Equipment',
    audience: "Northwind's dispatchers and technicians",
  },
  {
    id: 'compliance',
    tab: 'Installation compliance',
    tenant: 'Ridgeline Solar',
    requester: 'Amara, head of installs',
    request:
      'Require an inspection checklist and three verified photos for commercial jobs, and supervisor approval above $5,000.',
    clarification:
      'I read “above $5,000” as commercial jobs over $5,000. Standard jobs can be completed as they are today.',
    outline: [
      {
        heading: 'Placement',
        items: ['Installation compliance panel on the job page'],
      },
      {
        heading: 'Data',
        items: ['Inspection checklist answers for each job'],
      },
      {
        heading: 'Rule, checked when a job is completed',
        items: [
          'Commercial jobs need a complete checklist and 3 verified photos',
          'Commercial jobs over $5,000 also need supervisor approval',
        ],
      },
    ],
    capabilities: [
      'jobs.get (read)',
      'Verified photos and approvals (FieldOps records)',
      'job.beforeComplete (rule hook)',
    ],
    navItem: null,
    activeNav: 'Jobs',
    audience: "Ridgeline's installers and supervisors",
  },
  {
    id: 'team',
    tab: 'Team workspace',
    tenant: 'Harbor Electric',
    requester: 'Mei, install team lead',
    request:
      'Create a workspace for the installation team with our open jobs and handoff notes between shifts.',
    clarification:
      'Which jobs count as the installation team’s? I’ll use open jobs assigned to members of the Installation team in FieldOps.',
    outline: [
      {
        heading: 'Pages',
        items: ['Install team workspace, visible to the Installation team'],
      },
      {
        heading: 'Data',
        items: ['Handoff notes and a “needs handoff” flag on each job'],
      },
      {
        heading: 'Views',
        items: ['All open jobs, flagged for handoff, due today'],
      },
    ],
    capabilities: ['jobs.list (read)', 'teams.members (read)', 'Feature records'],
    navItem: 'Install team',
    activeNav: 'Install team',
    audience: "Harbor's Installation team",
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

export interface TeamJob {
  readonly id: string;
  readonly title: string;
  readonly site: string;
  readonly technician: string;
  readonly due: string;
  readonly flagged: boolean;
  readonly note: string;
}

export const teamJobs: readonly TeamJob[] = [
  {
    id: 'J-3310',
    title: 'Panel upgrade to 200 A',
    site: '41 Oak St',
    technician: 'Luis Ortega',
    due: DEMO_TODAY,
    flagged: true,
    note: 'Utility disconnect booked for 2 pm. Meter seal still on site.',
  },
  {
    id: 'J-3314',
    title: 'EV charger, 6 bays',
    site: 'Dunmore Apartments',
    technician: 'Priya Nair',
    due: DEMO_TODAY,
    flagged: false,
    note: '',
  },
  {
    id: 'J-3321',
    title: 'New service drop',
    site: 'Kiln Yard Studios',
    technician: 'Luis Ortega',
    due: '2026-12-04',
    flagged: false,
    note: '',
  },
  {
    id: 'J-3326',
    title: 'Generator transfer switch',
    site: 'Brookside Vet',
    technician: 'Sam Whitford',
    due: '2026-12-05',
    flagged: true,
    note: 'Owner wants a walkthrough before cutover. Call ahead.',
  },
  {
    id: 'J-3329',
    title: 'Warehouse lighting retrofit',
    site: 'Ashby Foods',
    technician: 'Priya Nair',
    due: '2026-12-08',
    flagged: false,
    note: '',
  },
];

/** The compliance job as FieldOps stores it, plus the synthetic evidence the demo can toggle. */
export interface ComplianceState {
  readonly kind: 'commercial' | 'standard';
  readonly valueDollars: number;
  readonly checklist: {
    readonly panels: boolean;
    readonly wiring: boolean;
    readonly labels: boolean;
  };
  readonly photos: readonly {
    readonly id: string;
    readonly label: string;
    readonly verified: boolean;
  }[];
  readonly supervisorApproved: boolean;
}

export const initialCompliance: ComplianceState = {
  kind: 'commercial',
  valueDollars: 7800,
  checklist: { panels: true, wiring: true, labels: false },
  photos: [
    { id: 'p1', label: 'Array, east', verified: true },
    { id: 'p2', label: 'Array, west', verified: true },
    { id: 'p3', label: 'Inverter', verified: false },
    { id: 'p4', label: 'Labels', verified: false },
  ],
  supervisorApproved: false,
};

export const REQUIRED_VERIFIED_PHOTOS = 3;
export const APPROVAL_THRESHOLD_DOLLARS = 5000;

/**
 * The compliance rule from the scenario, deterministic: commercial jobs need a complete checklist
 * and three verified photos; commercial jobs over $5,000 also need supervisor approval. Returns
 * every unmet requirement, in a fixed order.
 */
export function complianceProblems(state: ComplianceState): string[] {
  if (state.kind !== 'commercial') return [];
  const problems: string[] = [];
  const { panels, wiring, labels } = state.checklist;
  if (!(panels && wiring && labels)) {
    problems.push('Finish the inspection checklist.');
  }
  const verified = state.photos.filter((photo) => photo.verified).length;
  if (verified < REQUIRED_VERIFIED_PHOTOS) {
    problems.push(
      `Verify ${REQUIRED_VERIFIED_PHOTOS - verified} more photo${REQUIRED_VERIFIED_PHOTOS - verified === 1 ? '' : 's'} (${verified} of ${REQUIRED_VERIFIED_PHOTOS} verified).`,
    );
  }
  if (state.valueDollars > APPROVAL_THRESHOLD_DOLLARS && !state.supervisorApproved) {
    problems.push('Get supervisor approval: this commercial job is over $5,000.');
  }
  return problems;
}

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
