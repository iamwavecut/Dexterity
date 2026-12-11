// Commands for the side panel. Dexter-1 takes one concrete mouse action per instruction (its
// limitations: "It needs specific, concrete instructions" and "is best at executing 1-task
// instructions"), so a scenario is a list of such instructions, run one after another.
// The demo scenarios are the prompts of the web episodes in the Dexter-1 release post
// (https://steelmanlabs.com/blog/dexter-1-08b, replayer/episodes.json), in their order, without the
// planner's retries and pixel corrections. They name things on those pages: they show the phrasing
// that works, to adapt to the page in front of you. The component demos are ComponentBench v2 tasks
// (MIT, https://github.com/TianchenGuan/ComponentBench): `task` is the task id, `url` its live page.
// In "Date range" the day is named by its column ("We"): with the release's words the 3-bit model
// clicked the 19th below it (2 runs of 2); with these it chose the 12th (4 runs of 5).

// Templates insert one line; "…" marks what to fill in.
export const TEMPLATES = [
  { label: 'Click', text: 'Click the "…" button' },
  { label: 'Menu item', text: 'Click "…" in the … menu' },
  { label: 'Checkbox', text: 'Click the "…" checkbox' },
  { label: 'Date', text: 'Click "…" in the … calendar' },
  { label: 'Right-click', text: 'Right-click the "…" cell in the "…" row' },
  { label: 'Double-click', text: 'Double-click "…"' },
  { label: 'Drag', text: 'Drag "…" into "…"' },
  { label: 'Slider', text: 'Drag the left handle of the "…" slider to the … mark' },
  { label: 'Scroll', text: 'Scroll down until "…" is visible' },
  // run by the extension itself, not the model (lines.js; the planner of the Dexter-1 release ran its
  // pixel drags itself too)
  { label: 'Drag by pixels', text: 'Drag from (…, …) to (…, …)' },
  { label: 'Type', text: 'Type "…"' },
  { label: 'Key', text: 'Press Enter' },
  { label: 'Scroll here', text: 'Scroll down 5' },
  { label: 'Wait', text: 'Wait 2 s' },
  { label: 'Dance', text: 'Dance' },
];

export const SCENARIOS = [
  { group: 'Everyday', items: [
    { name: 'Accept cookies', lines: ['Click the "Accept all" button in the cookie banner'] },
    { name: 'Close the dialog', lines: ['Click the close button in the top right corner of the dialog'] },
    { name: 'Next page', lines: ['Scroll down until the "Next" button is visible', 'Click the "Next" button'] },
    { name: 'First search result', lines: ['Click the title of the first search result'] },
    { name: 'Play the video', lines: ['Click the play button in the center of the video'] },
    { name: 'Sort by price', lines: ['Click the "Sort by" dropdown', 'Click "Price" in the Sort by menu'] },
    { name: 'Back to the top', lines: ['Scroll up until the page header is visible'] },
  ] },
  { group: 'Dexter-1 demos: components', items: [
    { name: 'Context menu', task: 'context_menu-antd-v2-T01', url: 'https://www.interfacegym.com/task/context_menu-antd-v2-T01?mode=benchmark&bench=v2', lines: ['Right-click the "20" Total cell in the "Gamma" row', 'Click "Export as CSV" in the context menu'] },
    { name: 'Drag between lists', task: 'drag_drop_between_lists-mantine-v2-T31', url: 'https://www.interfacegym.com/task/drag_drop_between_lists-mantine-v2-T31?mode=benchmark&bench=v2', lines: ['Click the "Edit integrations" button', 'Drag "Slack" into "Connected integrations"', 'Click the "Cancel" button', 'Click "Discard changes"'] },
    { name: 'Transfer list', task: 'transfer_list-mui-v2-T10', url: 'https://www.interfacegym.com/task/transfer_list-mui-v2-T10?mode=benchmark&bench=v2', lines: ['Click the "Customize columns" button', 'Click the "Profit margin" checkbox', 'Click the ">" button', 'Click the "Notes" checkbox', 'Click the "<" button', 'Click the "Save columns" button'] },
    { name: 'Range slider', task: 'slider_range-mantine-v2-T44', url: 'https://www.interfacegym.com/task/slider_range-mantine-v2-T44?mode=benchmark&bench=v2', lines: ['Drag the left handle of the "Release window" slider to the 35 mark', 'Drag the right handle of the "Release window" slider to the 80 mark'] },
    { name: 'Date range', task: 'date_picker_range-mantine-v2-T18', url: 'https://www.interfacegym.com/task/date_picker_range-mantine-v2-T18?mode=benchmark&bench=v2', lines: ['Click the "Pick dates range" button under "Outage window"', 'Click the date "12" in the "We" column of the May 2027 calendar', 'Click the date "12" in the "We" column of the May 2027 calendar', 'Click the "Save maintenance" button'] },
  ] },
  { group: 'Dexter-1 demos: websites', items: [
    { name: 'Hotel search (Drury Hotels)', lines: ['Click the "Where to?" field', 'Click the "Denver, CO" destination option', 'Click the calendar icon beside the reservation dates', 'Click the right arrow above the calendar months', 'Click the right arrow above the calendar months', 'Click the right arrow above the calendar months', 'Click day "3" in the "April 2027" calendar', 'Click day "4" in the "April 2027" calendar', 'Click the "Apply" button', 'Click "1 Room, 1 Guest"', 'Click the plus button in the "Adults" column', 'Click "DONE" in the room and guest panel', 'Click the red "SEARCH" button'] },
    { name: 'Hostel dates (Hostelworld)', lines: ['Scroll down until December calendar date "11" is visible', 'Click Friday "11" in the December 2026 calendar', 'Click Sunday "13" in the December 2026 calendar', 'Click the "Guests" field', 'Click the minus button in the Guests menu once', 'Click the "Let\'s go!" search button', 'Scroll down until the first regular hostel result below any "Featured Properties" strip is visible'] },
    { name: 'Flight search (Booking.com)', lines: ['Click the "New York, NY (NYC – All Airports)" suggestion beneath the origin field', 'Click the "San Francisco, CA (SFO)" suggestion under the destination field', 'Click "Wed, Dec 9" in Select dates', 'Click Friday "11" in the December 2026 calendar', 'Click Tuesday "15" in the December 2026 calendar', 'Click the "2 adults · 0 children · 1 room" field', 'Click the plus button on the "Children" row'] },
    { name: 'Sort campsites (Recreation.gov)', lines: ['Click the "Sort by Best Match" dropdown', 'Click "Price" in the Sort by menu'] },
    { name: 'Job filters (OhioMeansJobs)', lines: ['Click the blue "Search" button to the right of "Radius"', 'Click the "Filters" icon above the search fields'] },
  ] },
];

// How a line ends: at its first button release, or when the model reports the task done. A scroll,
// a double click or a hover has no single release that completes it.
export const endRuleFor = (line, base) => (/^\s*(scroll|double[- ]?click|hover|move)\b/i.test(line) ? 'status' : base);

export const linesOf = text => text.split('\n').map(l => l.trim()).filter(Boolean);
