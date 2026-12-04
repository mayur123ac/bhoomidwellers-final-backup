// Role-specific onboarding step content.
//
// Each role gets tailored descriptions for the 5 walkthrough steps.
// The step structure is shared; only the text and icon hints change.

export interface OnboardingStepContent {
  title: string;
  subtitle: string;
  points: string[];
}

export interface OnboardingConfig {
  welcomeSubtitle: string;
  steps: OnboardingStepContent[];
}

const sharedSteps = {
  welcome: {
    title: "Welcome to Bhoomi Dwellers",
    subtitle: "Your real estate CRM is ready",
  },
  ready: {
    title: "You're All Set!",
    subtitle: "Your workspace is ready. Let's get started.",
    points: [
      "Your dashboard is personalized for your role",
      "Settings are available from the sidebar anytime",
      "Need help? Reach out to your administrator",
    ],
  },
};

const roleConfigs: Record<string, OnboardingConfig> = {
  receptionist: {
    welcomeSubtitle: "Your front-desk command center awaits",
    steps: [
      {
        title: "Your Dashboard",
        subtitle: "Everything starts here",
        points: [
          "See all walk-in enquiries and new leads at a glance",
          "Quick-add visitors with the enquiry form",
          "Live activity feed shows what's happening right now",
        ],
      },
      {
        title: "Managing Enquiries",
        subtitle: "Capture every visitor",
        points: [
          "Log walk-in details: name, phone, budget, project interest",
          "Assign leads to sales managers instantly",
          "Track site visit status and follow-up schedules",
        ],
      },
      {
        title: "Quick Actions",
        subtitle: "One tap away",
        points: [
          "Create new enquiry from the top bar",
          "Search leads by name, phone, or email",
          "Filter by date, status, or assigned manager",
        ],
      },
    ],
  },

  "sales manager": {
    welcomeSubtitle: "Your sales pipeline is waiting",
    steps: [
      {
        title: "Your Sales Dashboard",
        subtitle: "Track your pipeline",
        points: [
          "View all your assigned leads and their current stage",
          "Pipeline overview shows deals from enquiry to booking",
          "Performance metrics track your conversion rates",
        ],
      },
      {
        title: "Working with Leads",
        subtitle: "Close deals faster",
        points: [
          "Open any lead to see full history and follow-ups",
          "Schedule site visits and log meeting notes",
          "Move leads through stages as they progress",
        ],
      },
      {
        title: "Quick Actions",
        subtitle: "Stay on top of your day",
        points: [
          "Follow-up reminders keep you on schedule",
          "Create bookings directly from qualified leads",
          "Access your performance stats anytime",
        ],
      },
    ],
  },

  "site head": {
    welcomeSubtitle: "Your site operations hub",
    steps: [
      {
        title: "Site Overview",
        subtitle: "Command your site",
        points: [
          "Dashboard shows all site activity and lead status",
          "Monitor team performance across your location",
          "Track site visits, bookings, and revenue in real time",
        ],
      },
      {
        title: "Team & Lead Management",
        subtitle: "Oversee your team",
        points: [
          "View leads across all sales managers at your site",
          "Reassign leads when needed for better coverage",
          "Approve or escalate deals that need attention",
        ],
      },
      {
        title: "Quick Actions",
        subtitle: "Key tools at your fingertips",
        points: [
          "Filter by sales manager to review individual pipelines",
          "Mark leads as lost with documented reasons",
          "Access site-level analytics and reports",
        ],
      },
    ],
  },

  admin: {
    welcomeSubtitle: "Full control over your CRM",
    steps: [
      {
        title: "Admin Dashboard",
        subtitle: "The big picture",
        points: [
          "Organization-wide KPIs: leads, bookings, revenue",
          "Employee performance comparisons at a glance",
          "Revenue intelligence with deal-stage analytics",
        ],
      },
      {
        title: "Managing Your Team",
        subtitle: "People & permissions",
        points: [
          "Add employees and assign roles from Settings",
          "Monitor attendance, sessions, and activity",
          "Manage inventory, bookings, and financial records",
        ],
      },
      {
        title: "Quick Actions",
        subtitle: "Power tools",
        points: [
          "Settings lets you configure the entire workspace",
          "Bulk operations for leads, inventory, and employees",
          "Channel partner management and commission tracking",
        ],
      },
    ],
  },

  caller: {
    welcomeSubtitle: "Your calling workspace is ready",
    steps: [
      {
        title: "Caller Dashboard",
        subtitle: "Your leads queue",
        points: [
          "See assigned leads prioritized for outreach",
          "One-click call logging after each conversation",
          "Track call outcomes and schedule callbacks",
        ],
      },
      {
        title: "Working Calls",
        subtitle: "Make every call count",
        points: [
          "Open a lead to see full context before calling",
          "Log disposition: interested, not reachable, callback, etc.",
          "Schedule follow-ups that appear as reminders",
        ],
      },
      {
        title: "Quick Actions",
        subtitle: "Stay efficient",
        points: [
          "Filter leads by call status or last contact date",
          "Search by name or phone number",
          "Review your daily call stats",
        ],
      },
    ],
  },

  "sourcing manager": {
    welcomeSubtitle: "Channel partner operations hub",
    steps: [
      {
        title: "Sourcing Dashboard",
        subtitle: "Partner management",
        points: [
          "View all channel partners and their performance",
          "Track enquiries sourced through each partner",
          "Monitor commission status and payouts",
        ],
      },
      {
        title: "Partner Operations",
        subtitle: "Manage relationships",
        points: [
          "Add new channel partners with office visit records",
          "Review partner-sourced leads and conversions",
          "Communicate via the built-in partner chat",
        ],
      },
      {
        title: "Quick Actions",
        subtitle: "Essential tools",
        points: [
          "Search partners by name or phone",
          "Filter by performance or activity status",
          "Access commission reports and analytics",
        ],
      },
    ],
  },

  hr: {
    welcomeSubtitle: "Your HR management center",
    steps: [
      {
        title: "HR Dashboard",
        subtitle: "People operations",
        points: [
          "Employee directory with attendance overview",
          "Payroll processing and salary management",
          "Leave requests and HR Connect inbox",
        ],
      },
      {
        title: "Daily Operations",
        subtitle: "Manage your team",
        points: [
          "Review attendance records and anomalies",
          "Process payroll with additions and deductions",
          "Handle employee requests through HR Connect",
        ],
      },
      {
        title: "Quick Actions",
        subtitle: "HR essentials",
        points: [
          "Run attendance reports by date range",
          "Export payroll data for accounting",
          "Review and respond to pending HR requests",
        ],
      },
    ],
  },
};

// Default fallback for unrecognized roles
const defaultConfig: OnboardingConfig = {
  welcomeSubtitle: "Your workspace is ready",
  steps: [
    {
      title: "Your Dashboard",
      subtitle: "Home base",
      points: [
        "Your personalized view shows what matters most",
        "Navigate using the sidebar on the left",
        "Key metrics and actions are always visible",
      ],
    },
    {
      title: "Getting Around",
      subtitle: "Find what you need",
      points: [
        "Use the sidebar to switch between sections",
        "Search to quickly find leads, bookings, or people",
        "Settings let you customize your experience",
      ],
    },
    {
      title: "Quick Actions",
      subtitle: "Work efficiently",
      points: [
        "Notifications keep you updated on important changes",
        "Your profile and preferences are in Settings",
        "Reach out to your admin if you need help",
      ],
    },
  ],
};

export function getOnboardingConfig(role: string): OnboardingConfig {
  const normalized = role.toLowerCase().trim().replace(/_/g, " ");
  return roleConfigs[normalized] ?? defaultConfig;
}

export { sharedSteps };
