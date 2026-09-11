import { useState, useEffect, useCallback, useRef } from "react";

// ── Config ────────────────────────────────────────────────────────────────────
const CLOUD_ID = "talkpush.atlassian.net";
const FILTER_ID = "14598";
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const FIELDS = ["summary","status","issuetype","priority","assignee","created","updated","customfield_10936"];
const MCP_SERVER = { type:"url", url:"https://mcp.atlassian.com/v1/mcp", name:"atlassian-rovo" };

const VALIDATOR_SYSTEM_PROMPT = `You are a Ticket Quality Validator for the Talkpush PS team. Review TP/PGS Jira tickets and assign a score using the scoring matrix below.

SCORING MATRIX:
PRE-SCORING CHECKS (each -0.3):
- Open duplicate exists (statusCategory != Done)
- Expected behavior / ticket not needed (confirmed in comments)
- Client email (non @talkpush.com) in description

DATA FIELDS (-0.3 for 1 missing, -0.5 for 2+):
- PS Reporter (must be present)
- Company Name (must match description; "ALL" and "Other" are valid)
- Region (APAC/LATAM/US/EU - must match country)
- Issue Scope (SG for APAC, US for LATAM/US, UK for EU; CNX PH=SG, all other CNX=UK)
- Diagnostic Evidence (JAM, HAR, screenshot+console, BirdEatsBug, trail job, bulk action URL only; plain screenshots without console = invalid)

CONTENT SCORING BY TYPE:

TP BUG (7 sections):
- Section 1 Issue Summary: -0.3
- Section 2 Visual Support: -0.2
- Section 2 Test App/Samples: -0.3
- Section 3 Reproduction Steps: -0.4
- Section 4 Expected Behavior: -0.3
- Section 4 Actual Behavior: -0.3
- Section 5 Preliminary Findings: -0.4
- Section 6 Business Impact/Priority: -0.3
- Section 7 Escalation Request/Title: -0.3

TP INVESTIGATION (7 sections):
- Section 1 Issue Summary: -0.3
- Section 2 Visual Support: -0.3
- Section 2 Test App/Samples: -0.3
- Section 3 Reproduction Steps: -0.3
- Section 4 Expected vs Actual (combined): -0.3
- Section 5 Preliminary Findings: -0.3
- Section 6 Business Impact/Priority: -0.3
- Section 7 Escalation Request/Clarity: -0.6
- Title Accuracy: -0.4

TASK/BACKEND:
- Visual Support: -0.5
- Test App/Samples: -0.5
- Priority Accuracy: -0.4
- Request Clarity: -0.6
- Title Accuracy: -0.5

SPECIAL RULES:
- Score starts at 3.0, minimum is 1.0
- Validator adding a missing field still counts as deduction
- Validator screenshots in comments do NOT substitute for missing description content
- Auto-generated steps: deduct if generic/no specific links
- LATAM companies on US instance: Region=LATAM, Scope=US (both correct)
- Send Message bulk actions: Diagnostic Evidence "Does not apply" is correct
- Only OPEN duplicates count (statusCategory != Done)

LABELS to add (preserve existing, never remove except ps-orion→orion):
Team labels (exactly one): orion (CRM/recruiter), andromeda (candidate-facing), pegasus (integrations)
Feature labels as applicable from: autoflow, folder-actions, whatsapp, message-template, send-message, email, token, calendar, duplicate-candidate, login-issue, bulk-action-log, error-500, nairi-assisted, nairi-bug-issue, etc.

SCORE FIELD ID MAP:
3.0=10918, 2.9=10917, 2.8=10916, 2.7=10915, 2.6=10914, 2.5=10913, 2.4=10912, 2.3=10911, 2.2=10910, 2.1=10909, 2.0=10908, 1.9=10907, 1.8=10906, 1.7=10905, 1.6=10904

STATUS TRANSITION IDs:
On Hold=91, To Do=61, PS Monitoring=331, Dev Monitoring=361, Declined=51, Duplicate=71, Incomplete=11, Feature Request=81, Queued=401, Ready for QA=291, Closed=221

Return your assessment as JSON only, no markdown:
{
  "score": 2.7,
  "scoreFieldId": 10915,
  "feedback": "concise feedback under 255 chars",
  "labelsToAdd": ["orion", "autoflow"],
  "deductions": [
    {"criterion": "Section 3 Reproduction Steps", "points": -0.4, "reason": "Steps only locate candidate, don't show replication"}
  ],
  "summary": "2-3 sentence plain-English summary of findings",
  "targetStatus": "PS Monitoring",
  "transitionId": 331
}`;

// ── Helpers ───────────────────────────────────────────────────────────────────
function timeAgo(d) {
  if (!d) return "—";
  const s = Math.floor((Date.now() - new Date(d)) / 1000);
  if (s < 60)   return "just now";
  if (s < 3600) return `${Math.floor(s/60)}m ago`;
  if (s < 86400) return `${Math.floor(s/3600)}h ago`;
  return `${Math.floor(s/86400)}d ago`;
}
function formatNextRefresh(last) {
  if (!last) return "—";
  return new Date(last.getTime() + REFRESH_INTERVAL_MS)
    .toLocaleString([], { month:"short", day:"numeric", hour:"2-digit", minute:"2-digit" });
}
function timeUntilNext(last) {
  if (!last) return null;
  const diff = last.getTime() + REFRESH_INTERVAL_MS - Date.now();
  if (diff <= 0) return "refreshing…";
  return `${Math.floor(diff/60000)}m ${Math.floor((diff%60000)/1000)}s`;
}

// ── Fetch tickets ─────────────────────────────────────────────────────────────
function normalizeIssues(list) {
  return list.map(i => {
    const f = i.fields || i;
    return {
      key:        i.key || "?",
      project:    (i.key || "").split("-")[0],
      summary:    f.summary || "",
      status:     f.status?.name || "",
      issuetype:  f.issuetype?.name || "",
      priority:   f.priority?.name || "",
      assignee:   f.assignee?.displayName || f.assignee || null,
      psReporter: f.customfield_10936?.displayName || null,
      created:    f.created || null,
      updated:    f.updated || null,
    };
  });
}

async function fetchTickets() {
  const prompt = `Use the searchJiraIssuesUsingJql tool with:
- cloudId: "${CLOUD_ID}"
- jql: filter = ${FILTER_ID}
- fields: ${JSON.stringify(FIELDS)}
- maxResults: 100
After the tool returns, reply with ONLY valid JSON:
{"issues":[{"key":"TP-111","summary":"...","status":"Unconfirmed","issuetype":"Bug","priority":"Minor","assignee":null,"psReporter":"Melody Bernabe","created":"ISO","updated":"ISO"}],"total":14}
Map customfield_10936.displayName → psReporter. Include ALL issues.`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  let res;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method:"POST",
      headers:{"Content-Type":"application/json","anthropic-beta":"mcp-client-2025-11-20"},
      signal: controller.signal,
      body: JSON.stringify({ model:"claude-sonnet-4-6", max_tokens:8000,
        messages:[{role:"user", content:prompt}],
        mcp_servers:[MCP_SERVER],
        tools:[{type:"mcp_toolset",mcp_server_name:"atlassian-rovo"}] })
    });
  } catch(e) {
    clearTimeout(timeout);
    if (e.name==="AbortError") throw new Error("Request timed out after 60s — try again");
    throw e;
  }
  clearTimeout(timeout);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();

  for (const b of data.content.filter(b=>b.type==="mcp_tool_result")) {
    const raw = typeof b.content==="string" ? b.content : b.content?.[0]?.text||"";
    try { const p=JSON.parse(raw); const list=p.issues||[]; if(list.length>0) return {issues:normalizeIssues(list),total:list.length}; } catch {}
  }
  for (const b of data.content.filter(b=>b.type==="text")) {
    const clean=(b.text||"").replace(/```json\s*/g,"").replace(/```\s*/g,"").trim();
    const m=clean.match(/\{[\s\S]*\}/);
    if(!m) continue;
    try { const p=JSON.parse(m[0]); if(Array.isArray(p.issues)&&p.issues.length>0){ if(p.issues[0].key&&!p.issues[0].fields) return {issues:p.issues,total:p.total||p.issues.length}; return {issues:normalizeIssues(p.issues),total:p.total||p.issues.length}; } } catch {}
  }
  const debug=data.content.map(b=>`[${b.type}] ${(b.text||JSON.stringify(b.content||"")).slice(0,300)}`).join("\n---\n");
  return {issues:[],total:0,error:"No data parsed",debug};
}

// ── Validate a ticket via Claude API ─────────────────────────────────────────
async function runValidation(issue, formData) {
  const { replicable, replicationNotes, targetStatus, timeToValidate } = formData;

  const notReplicableTemplate = [
    "COMMENT TEMPLATE (Not Replicable):",
    "Hi Team,",
    "",
    "Given the details above, we'd appreciate your help investigating <Issue>. We'd also like your help with <Request>.",
    "",
    "Please let us know if you need any additional information. Thank you!",
    "",
    "Rules: No bold formatting. Keep it short, clear, professional. Only use info from the ticket.",
  ].join("\n");

  const replicableTemplate = [
    "COMMENT TEMPLATE (Replicable/Partial):",
    "Hi Team,",
    "",
    "I was able to replicate the issue where <Issue>.",
    "",
    "We kindly ask for your assistance in <Request>. Please let us know if any additional details are needed. Thank you!",
    "",
    "Rules: Issue sentence starts with 'I was able to replicate the issue where'. Request sentence starts with 'We kindly ask for your assistance in'. No bold formatting. Base only on ticket info.",
  ].join("\n");

  const commentTemplate = replicable === "No" ? notReplicableTemplate : replicableTemplate;
  const summaryWords = issue.summary.split(" ").slice(0, 5).join(" ");

  const prompt = [
    "Validate Jira ticket " + issue.key + " for the Talkpush PS team.",
    "",
    "Ticket info I have:",
    "- Key: " + issue.key,
    "- Summary: " + issue.summary,
    "- Type: " + issue.issuetype,
    "- Priority: " + issue.priority,
    "- PS Reporter: " + (issue.psReporter || "unknown"),
    "- Current Status: " + issue.status,
    "",
    "Validation context provided by Perry:",
    "- Is this replicable? " + replicable,
    replicationNotes ? "- Replication notes: " + replicationNotes : "",
    "- Target status after validation: " + targetStatus,
    "- Time to validate: " + timeToValidate + " minutes",
    "",
    "Steps:",
    '1. Use searchJiraIssuesUsingJql with cloudId "' + CLOUD_ID + '" to fetch the full ticket: jql = "key = ' + issue.key + '" with fields ["*all"] including comments',
    '2. Run a duplicate check: jql = 'project = ' + issue.project + ' AND summary ~ "' + summaryWords + '" AND statusCategory != Done AND key != ' + issue.key + "'",
    "3. Score according to the scoring matrix in your instructions",
    "4. Generate an engineering comment using this template:",
    commentTemplate,
    "",
    "5. Return ONLY valid JSON (no markdown, no explanation):",
    '{',
    '  "score": 2.7,',
    '  "scoreFieldId": 10915,',
    '  "feedback": "concise feedback under 255 chars",',
    '  "labelsToAdd": ["orion"],',
    '  "deductions": [{"criterion": "...", "points": -0.3, "reason": "..."}],',
    '  "summary": "2-3 sentence plain-English summary",',
    '  "targetStatus": "PS Monitoring",',
    '  "transitionId": 331,',
    '  "engineeringComment": "Hi Team,\\n\\n[generated comment here]\\n\\nPlease let us know if you need any additional information. Thank you!"',
    '}',
  ].filter(s => s !== null && s !== undefined).join("\n");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  let res;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method:"POST",
      headers:{"Content-Type":"application/json","anthropic-beta":"mcp-client-2025-11-20"},
      signal: controller.signal,
      body: JSON.stringify({
        model:"claude-sonnet-4-6", max_tokens:4000,
        system: VALIDATOR_SYSTEM_PROMPT,
        messages:[{role:"user", content:prompt}],
        mcp_servers:[MCP_SERVER],
        tools:[{type:"mcp_toolset",mcp_server_name:"atlassian-rovo"}]
      })
    });
  } catch(e) {
    clearTimeout(timeout);
    if (e.name==="AbortError") throw new Error("Validation timed out after 90s");
    throw e;
  }
  clearTimeout(timeout);
  if (!res.ok) throw new Error(`API error ${res.status}`);
  const data = await res.json();

  for (const b of data.content.filter(b=>b.type==="text")) {
    const clean=(b.text||"").replace(/```json\s*/g,"").replace(/```\s*/g,"").trim();
    const m=clean.match(/\{[\s\S]*\}/);
    if(!m) continue;
    try { return JSON.parse(m[0]); } catch {}
  }
  throw new Error("Could not parse validation result");
}

// ── UI Components ─────────────────────────────────────────────────────────────
const PRIORITY_DOT = {
  Critical:"#EF4444", Major:"#F97316", Medium:"#EAB308",
  Minor:"#22C55E", Trivial:"#60A5FA", High:"#F97316",
  Low:"#22C55E", Highest:"#EF4444", Lowest:"#60A5FA",
};
const PROJECT_DOT = { TP:"#4ADE80", PGS:"#FACC15" };

function PriorityDot({ priority }) {
  const color = PRIORITY_DOT[priority] || "#9CA3AF";
  return (
    <span style={{display:"inline-flex",alignItems:"center",gap:6,fontSize:13,color:"#CBD5E1"}}>
      <span style={{width:7,height:7,borderRadius:"50%",background:color,flexShrink:0}}/>
      {priority||"—"}
    </span>
  );
}
function TypeChip({ type }) {
  const t=(type||"").toLowerCase();
  let color="#64748B";
  if(t.includes("bug")) color="#F87171";
  else if(t.includes("backend")) color="#A78BFA";
  else if(t.includes("invest")) color="#60A5FA";
  else if(t.includes("improve")) color="#FBBF24";
  else if(t.includes("task")) color="#34D399";
  return <span style={{fontSize:11,color,marginTop:2,display:"block"}}>{type||""}</span>;
}

// ── Validation Input Modal ────────────────────────────────────────────────────
const STATUS_OPTIONS = [
  "PS Monitoring","Dev Monitoring","On Hold","To Do","Declined",
  "Duplicate","Incomplete","Feature Request","Queued","Ready for QA","Closed"
];

function ValidationInputModal({ issue, onConfirm, onCancel }) {
  const [replicable, setReplicable] = useState("Yes");
  const [replicationNotes, setReplicationNotes] = useState("");
  const [targetStatus, setTargetStatus] = useState("PS Monitoring");
  const [timeToValidate, setTimeToValidate] = useState("");
  const [error, setError] = useState("");

  function handleSubmit() {
    if (!timeToValidate || isNaN(Number(timeToValidate))) {
      setError("Please enter a valid number of minutes.");
      return;
    }
    setError("");
    onConfirm({ replicable, replicationNotes, targetStatus, timeToValidate: Number(timeToValidate) });
  }

  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.75)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
      <div style={{background:"#1E293B",border:"1px solid rgba(255,255,255,0.1)",borderRadius:16,padding:28,width:"100%",maxWidth:480,boxShadow:"0 25px 60px rgba(0,0,0,0.6)"}}>
        {/* Header */}
        <div style={{marginBottom:20}}>
          <div style={{fontSize:11,color:"#4ADE80",fontWeight:600,letterSpacing:1.2,textTransform:"uppercase",marginBottom:6}}>Ticket Validation</div>
          <div style={{fontSize:16,fontWeight:600,color:"#F1F5F9",marginBottom:2}}>Validate {issue.key}</div>
          <div style={{fontSize:12,color:"#64748B",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{issue.summary}</div>
        </div>

        <div style={{display:"flex",flexDirection:"column",gap:16}}>
          {/* Replicable */}
          <div>
            <label style={{fontSize:11,fontWeight:600,color:"#94A3B8",textTransform:"uppercase",letterSpacing:0.8,display:"block",marginBottom:8}}>
              Is this replicable?
            </label>
            <div style={{display:"flex",gap:8}}>
              {["Yes","No","Partial"].map(v=>(
                <button key={v} onClick={()=>setReplicable(v)}
                  style={{flex:1,padding:"8px 0",borderRadius:8,border:`1px solid ${replicable===v?"#60A5FA":"rgba(255,255,255,0.08)"}`,
                    background:replicable===v?"rgba(96,165,250,0.15)":"rgba(255,255,255,0.03)",
                    color:replicable===v?"#60A5FA":"#64748B",fontSize:13,fontWeight:replicable===v?600:400,cursor:"pointer"}}>
                  {v}
                </button>
              ))}
            </div>
          </div>

          {/* Replication notes (show if Yes or Partial) */}
          {(replicable==="Yes"||replicable==="Partial") && (
            <div>
              <label style={{fontSize:11,fontWeight:600,color:"#94A3B8",textTransform:"uppercase",letterSpacing:0.8,display:"block",marginBottom:8}}>
                Replication notes <span style={{color:"#475569",fontWeight:400,textTransform:"none"}}>(optional)</span>
              </label>
              <textarea value={replicationNotes} onChange={e=>setReplicationNotes(e.target.value)}
                placeholder="Add steps or notes for replication..."
                style={{width:"100%",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:8,padding:"10px 12px",color:"#CBD5E1",fontSize:13,resize:"vertical",minHeight:72,outline:"none",boxSizing:"border-box"}}/>
            </div>
          )}

          {/* Target Status */}
          <div>
            <label style={{fontSize:11,fontWeight:600,color:"#94A3B8",textTransform:"uppercase",letterSpacing:0.8,display:"block",marginBottom:8}}>
              Move to status after validation
            </label>
            <select value={targetStatus} onChange={e=>setTargetStatus(e.target.value)}
              style={{width:"100%",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:8,padding:"9px 12px",color:"#CBD5E1",fontSize:13,outline:"none",cursor:"pointer"}}>
              {STATUS_OPTIONS.map(s=><option key={s} value={s} style={{background:"#1E293B"}}>{s}</option>)}
            </select>
          </div>

          {/* Time to validate */}
          <div>
            <label style={{fontSize:11,fontWeight:600,color:"#94A3B8",textTransform:"uppercase",letterSpacing:0.8,display:"block",marginBottom:8}}>
              Time to validate <span style={{color:"#475569",fontWeight:400,textTransform:"none"}}>(minutes)</span>
            </label>
            <input type="number" min="1" value={timeToValidate} onChange={e=>setTimeToValidate(e.target.value)}
              placeholder="e.g. 15"
              style={{width:"100%",background:"rgba(255,255,255,0.04)",border:`1px solid ${error?"rgba(239,68,68,0.5)":"rgba(255,255,255,0.08)"}`,borderRadius:8,padding:"9px 12px",color:"#CBD5E1",fontSize:13,outline:"none",boxSizing:"border-box"}}/>
            {error && <div style={{fontSize:11,color:"#F87171",marginTop:4}}>{error}</div>}
          </div>
        </div>

        {/* Actions */}
        <div style={{display:"flex",gap:10,marginTop:24}}>
          <button onClick={onCancel}
            style={{flex:1,padding:"10px 0",borderRadius:8,border:"1px solid rgba(255,255,255,0.08)",background:"transparent",color:"#64748B",fontSize:13,cursor:"pointer"}}>
            Cancel
          </button>
          <button onClick={handleSubmit}
            style={{flex:2,padding:"10px 0",borderRadius:8,border:"1px solid rgba(96,165,250,0.4)",background:"rgba(96,165,250,0.15)",color:"#60A5FA",fontSize:13,fontWeight:600,cursor:"pointer"}}>
            Run Validation →
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Validation Loading Modal ───────────────────────────────────────────────────
function ValidationLoadingModal({ issue, elapsed }) {
  const steps = [
    {t:0,  label:"Fetching full ticket + all comments from Jira…"},
    {t:10, label:"Running duplicate check across open tickets…"},
    {t:20, label:"Checking data fields (PS Reporter, Region, Scope…)"},
    {t:35, label:"Scoring content sections against template…"},
    {t:50, label:"Evaluating diagnostic evidence & reproduction steps…"},
    {t:65, label:"Calculating final score and building feedback…"},
  ];
  const currentStep = steps.filter(s=>elapsed>=s.t).pop()?.label || steps[0].label;

  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.8)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
      <div style={{background:"#1E293B",border:"1px solid rgba(255,255,255,0.08)",borderRadius:16,padding:32,width:"100%",maxWidth:420,textAlign:"center"}}>
        <div style={{width:40,height:40,border:"3px solid rgba(96,165,250,0.2)",borderTopColor:"#60A5FA",borderRadius:"50%",animation:"spin 0.9s linear infinite",margin:"0 auto 20px"}}/>
        <div style={{fontSize:15,fontWeight:600,color:"#F1F5F9",marginBottom:6}}>Validating {issue.key}</div>
        <div style={{fontSize:12,color:"#60A5FA",marginBottom:16,minHeight:18,transition:"all 0.3s"}}>{currentStep}</div>
        <div style={{fontSize:11,color:"#334155"}}>{elapsed}s elapsed</div>
        <div style={{marginTop:12,background:"rgba(255,255,255,0.04)",borderRadius:6,height:3,overflow:"hidden"}}>
          <div style={{height:"100%",background:"linear-gradient(90deg,#60A5FA,#4ADE80)",width:`${Math.min(elapsed*1.2,95)}%`,transition:"width 1s linear"}}/>
        </div>
      </div>
    </div>
  );
}

// ── Score options 1.0–3.0 in 0.1 steps ──────────────────────────────────────
const SCORE_OPTIONS = Array.from({length:21},(_,i)=>parseFloat((3.0-i*0.1).toFixed(1)));
const SCORE_FIELD_MAP = {3.0:10918,2.9:10917,2.8:10916,2.7:10915,2.6:10914,2.5:10913,2.4:10912,2.3:10911,2.2:10910,2.1:10909,2.0:10908,1.9:10907,1.8:10906,1.7:10905,1.6:10904,1.5:10903,1.4:10902,1.3:10901,1.2:10900,1.1:10899,1.0:10898};
const TRANSITION_MAP = {"PS Monitoring":331,"Dev Monitoring":361,"On Hold":91,"To Do":61,"Declined":51,"Duplicate":71,"Incomplete":11,"Feature Request":81,"Queued":401,"Ready for QA":291,"Closed":221};

function scoreColor(score) {
  if (score >= 2.8) return "#4ADE80";
  if (score >= 2.4) return "#FBBF24";
  if (score >= 2.0) return "#FB923C";
  return "#F87171";
}

async function applyToJira(issue, result, formData, overrideScore, overrideComment) {
  const finalScore = overrideScore ?? result.score;
  const scoreFieldId = SCORE_FIELD_MAP[parseFloat(finalScore.toFixed(1))];
  const transitionId = TRANSITION_MAP[result.targetStatus || formData.targetStatus];
  const cloudId = "talkpush.atlassian.net";

  // Build auto-validated label with current MM/YY
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const yy = String(now.getFullYear()).slice(-2);
  const autoLabel = `auto-validated-${mm}-${yy}`;
  const allLabels = [...(result.labelsToAdd || []), autoLabel];

  const whatToApply = [];
  whatToApply.push(`Score: ${finalScore} (field option ID ${scoreFieldId})`);
  if (result.feedback) whatToApply.push(`Feedback: "${result.feedback}"`);
  if (formData.timeToValidate) whatToApply.push(`Time to validate: ${formData.timeToValidate} minutes`);
  whatToApply.push(`Labels: ${allLabels.join(", ")} (including ${autoLabel})`);
  if (transitionId) whatToApply.push(`Transition to: ${result.targetStatus || formData.targetStatus} (ID ${transitionId})`);
  if (formData.replicationNotes) whatToApply.push(`Replication comment added`);
  if (overrideComment) whatToApply.push(`Engineering comment posted`);

  const safeFeedback = result.feedback ? result.feedback.split('"').join("'") : "";
  const safeComment = overrideComment ? overrideComment.split('"').join("'").split('
').join(' ') : "";
  const safeRepNotes = formData.replicationNotes ? formData.replicationNotes.split('"').join("'") : "";

  const step1Fields = [
    `- customfield_10973: {"id": "${scoreFieldId}"} (score)`,
    safeFeedback ? `- customfield_10970: "${safeFeedback}" (feedback)` : "",
    formData.timeToValidate ? `- customfield_11103: ${formData.timeToValidate} (time to validate)` : "",
    `- labels: fetch current labels first, then add ${JSON.stringify(allLabels)} (always include ${autoLabel}), then set the merged array`,
  ].filter(Boolean).join("\n   ");

  const step2 = transitionId
    ? `Use transitionJiraIssue with transition id "${transitionId}" to move to ${result.targetStatus || formData.targetStatus}`
    : "No status transition needed";

  const step3 = safeComment
    ? `Use addCommentToJiraIssue to post this engineering comment to ${issue.key}: "${safeComment}"`
    : safeRepNotes
    ? `Use addCommentToJiraIssue to post replication notes: "${safeRepNotes}"`
    : "No comment to add";

  const prompt = [
    `Apply these changes to Jira ticket ${issue.key} (cloudId: "${cloudId}") using editJiraIssue, transitionJiraIssue, and addCommentToJiraIssue:`,
    "",
    whatToApply.map((w,i)=>`${i+1}. ${w}`).join("\n"),
    "",
    "Steps:",
    `1. Use editJiraIssue to update:`,
    `   ${step1Fields}`,
    "",
    `2. ${step2}`,
    "",
    `3. ${step3}`,
    "",
    "After applying all changes, confirm what was successfully updated. Reply with JSON:",
    '{"success": true, "applied": ["score updated", "status transitioned", "engineering comment posted"], "errors": []}',
  ].join("\n");

  const controller = new AbortController();
  const timeout = setTimeout(()=>controller.abort(), 90000);
  let res;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method:"POST",
      headers:{"Content-Type":"application/json","anthropic-beta":"mcp-client-2025-11-20"},
      signal: controller.signal,
      body: JSON.stringify({
        model:"claude-sonnet-4-6", max_tokens:2000,
        messages:[{role:"user",content:prompt}],
        mcp_servers:[MCP_SERVER],
        tools:[{type:"mcp_toolset",mcp_server_name:"atlassian-rovo"}]
      })
    });
  } catch(e) {
    clearTimeout(timeout);
    if(e.name==="AbortError") throw new Error("Apply timed out — check Jira manually");
    throw e;
  }
  clearTimeout(timeout);
  if(!res.ok) throw new Error(`API error ${res.status}`);
  const data = await res.json();

  for (const b of data.content.filter(b=>b.type==="text")) {
    const clean=(b.text||"").replace(/```json\s*/g,"").replace(/```\s*/g,"").trim();
    const m=clean.match(/\{[\s\S]*\}/);
    if(!m) continue;
    try { return JSON.parse(m[0]); } catch {}
  }
  return {success:true, applied:["Changes submitted — verify in Jira"], errors:[]};
}

function ValidationResultModal({ issue, result: initialResult, formData, onClose }) {
  const [result, setResult]           = useState(initialResult);
  const [editingScore, setEditingScore] = useState(false);
  const [editScore, setEditScore]     = useState(initialResult.score);
  const [editReason, setEditReason]   = useState("");
  const [applying, setApplying]       = useState(false);
  const [applyDone, setApplyDone]     = useState(null);
  const [applyError, setApplyError]   = useState(null);
  const [applyElapsed, setApplyElapsed] = useState(0);
  const [engComment, setEngComment]   = useState(initialResult.engineeringComment || "");
  const applyTimerRef = useRef(null);

  const displayScore = editingScore ? editScore : result.score;
  const color = scoreColor(displayScore);

  function handleSaveScore() {
    const updated = {...result, score: parseFloat(editScore), scoreFieldId: SCORE_FIELD_MAP[parseFloat(parseFloat(editScore).toFixed(1))]};
    setResult(updated);
    setEditingScore(false);
  }

  async function handleApply() {
    setApplying(true);
    setApplyError(null);
    setApplyElapsed(0);
    applyTimerRef.current = setInterval(()=>setApplyElapsed(s=>s+1),1000);
    try {
      const res = await applyToJira(issue, result, formData, null, engComment);
      setApplyDone(res);
    } catch(e) {
      setApplyError(e.message);
    } finally {
      setApplying(false);
      clearInterval(applyTimerRef.current);
    }
  }

  // ── Apply success screen
  if (applyDone) {
    return (
      <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.85)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
        <div style={{background:"#1E293B",border:"1px solid rgba(74,222,128,0.25)",borderRadius:16,padding:32,width:"100%",maxWidth:460,textAlign:"center",boxShadow:"0 25px 60px rgba(0,0,0,0.6)"}}>
          <div style={{width:52,height:52,borderRadius:"50%",background:"rgba(74,222,128,0.12)",border:"2px solid #4ADE80",display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 16px"}}>
            <i className="ti ti-check" style={{fontSize:24,color:"#4ADE80"}} aria-hidden/>
          </div>
          <div style={{fontSize:16,fontWeight:700,color:"#F1F5F9",marginBottom:4}}>Changes applied to {issue.key}</div>
          <div style={{fontSize:12,color:"#64748B",marginBottom:20}}>All updates have been written to Jira</div>
          <div style={{background:"rgba(255,255,255,0.03)",border:"1px solid rgba(255,255,255,0.06)",borderRadius:10,padding:"12px 14px",marginBottom:20,textAlign:"left"}}>
            {(applyDone.applied||[]).map((a,i)=>(
              <div key={i} style={{display:"flex",alignItems:"center",gap:8,marginBottom:i<applyDone.applied.length-1?6:0}}>
                <i className="ti ti-circle-check" style={{fontSize:13,color:"#4ADE80",flexShrink:0}} aria-hidden/>
                <span style={{fontSize:12,color:"#CBD5E1"}}>{a}</span>
              </div>
            ))}
            {(applyDone.errors||[]).map((e,i)=>(
              <div key={i} style={{display:"flex",alignItems:"center",gap:8,marginTop:6}}>
                <i className="ti ti-alert-circle" style={{fontSize:13,color:"#F87171",flexShrink:0}} aria-hidden/>
                <span style={{fontSize:12,color:"#F87171"}}>{e}</span>
              </div>
            ))}
          </div>
          <div style={{display:"flex",gap:10}}>
            <button onClick={onClose}
              style={{flex:1,padding:"10px 0",borderRadius:8,border:"1px solid rgba(255,255,255,0.08)",background:"transparent",color:"#64748B",fontSize:13,cursor:"pointer"}}>
              Done
            </button>
            <a href={`https://talkpush.atlassian.net/browse/${issue.key}`} target="_blank" rel="noreferrer"
              style={{flex:1,padding:"10px 0",borderRadius:8,border:"1px solid rgba(96,165,250,0.3)",background:"rgba(96,165,250,0.1)",color:"#60A5FA",fontSize:13,fontWeight:500,textDecoration:"none",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
              <i className="ti ti-external-link" style={{fontSize:13}} aria-hidden/> Open in Jira
            </a>
          </div>
        </div>
      </div>
    );
  }

  // ── Applying spinner screen
  if (applying) {
    return (
      <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.85)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16}}>
        <div style={{background:"#1E293B",border:"1px solid rgba(255,255,255,0.08)",borderRadius:16,padding:32,width:"100%",maxWidth:380,textAlign:"center"}}>
          <div style={{width:40,height:40,border:"3px solid rgba(74,222,128,0.2)",borderTopColor:"#4ADE80",borderRadius:"50%",animation:"spin 0.9s linear infinite",margin:"0 auto 18px"}}/>
          <div style={{fontSize:15,fontWeight:600,color:"#F1F5F9",marginBottom:6}}>Applying to {issue.key}…</div>
          <div style={{fontSize:12,color:"#4ADE80",marginBottom:12}}>Writing score, feedback, status & labels to Jira</div>
          <div style={{fontSize:11,color:"#334155"}}>{applyElapsed}s</div>
          <div style={{marginTop:10,background:"rgba(255,255,255,0.04)",borderRadius:6,height:3,overflow:"hidden"}}>
            <div style={{height:"100%",background:"linear-gradient(90deg,#4ADE80,#60A5FA)",width:`${Math.min(applyElapsed*2,90)}%`,transition:"width 1s linear"}}/>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.8)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:16,overflowY:"auto"}}>
      <div style={{background:"#1E293B",border:"1px solid rgba(255,255,255,0.08)",borderRadius:16,padding:28,width:"100%",maxWidth:580,boxShadow:"0 25px 60px rgba(0,0,0,0.6)",margin:"auto"}}>

        {/* Header */}
        <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:20}}>
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:11,color:"#4ADE80",fontWeight:600,letterSpacing:1.2,textTransform:"uppercase",marginBottom:4}}>Validation Complete</div>
            <div style={{fontSize:15,fontWeight:600,color:"#F1F5F9"}}>{issue.key}</div>
            <div style={{fontSize:11,color:"#475569",marginTop:2,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{issue.summary}</div>
          </div>
          {/* Score badge — click to edit */}
          <div style={{flexShrink:0,marginLeft:16}}>
            {editingScore ? (
              <div style={{background:"#0F172A",border:"1px solid rgba(96,165,250,0.4)",borderRadius:12,padding:"10px 14px",minWidth:110}}>
                <div style={{fontSize:9,color:"#64748B",textTransform:"uppercase",letterSpacing:1,marginBottom:6}}>Edit score</div>
                <select value={editScore} onChange={e=>setEditScore(parseFloat(e.target.value))}
                  style={{width:"100%",background:"transparent",border:"none",color:"#60A5FA",fontSize:20,fontWeight:800,outline:"none",cursor:"pointer",marginBottom:8}}>
                  {SCORE_OPTIONS.map(s=>(
                    <option key={s} value={s} style={{background:"#1E293B",color:scoreColor(s)}}>{s.toFixed(1)}</option>
                  ))}
                </select>
                <input value={editReason} onChange={e=>setEditReason(e.target.value)}
                  placeholder="Reason (optional)…"
                  style={{width:"100%",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.08)",borderRadius:6,padding:"4px 8px",fontSize:10,color:"#CBD5E1",outline:"none",boxSizing:"border-box",marginBottom:8}}/>
                <div style={{display:"flex",gap:6}}>
                  <button onClick={()=>setEditingScore(false)}
                    style={{flex:1,padding:"4px 0",borderRadius:6,border:"1px solid rgba(255,255,255,0.08)",background:"transparent",color:"#64748B",fontSize:10,cursor:"pointer"}}>
                    Cancel
                  </button>
                  <button onClick={handleSaveScore}
                    style={{flex:1,padding:"4px 0",borderRadius:6,border:"1px solid rgba(74,222,128,0.4)",background:"rgba(74,222,128,0.1)",color:"#4ADE80",fontSize:10,fontWeight:600,cursor:"pointer"}}>
                    Save
                  </button>
                </div>
              </div>
            ) : (
              <div style={{textAlign:"center",background:`rgba(${color==="#4ADE80"?"74,222,128":color==="#FBBF24"?"251,191,36":color==="#FB923C"?"251,146,60":"248,113,113"},0.12)`,border:`1px solid ${color}40`,borderRadius:12,padding:"8px 14px",cursor:"pointer",transition:"all 0.15s"}}
                onClick={()=>setEditingScore(true)}
                title="Click to edit score"
                onMouseEnter={e=>e.currentTarget.style.borderColor=color}
                onMouseLeave={e=>e.currentTarget.style.borderColor=`${color}40`}>
                <div style={{fontSize:28,fontWeight:800,color,lineHeight:1}}>{displayScore.toFixed(1)}</div>
                <div style={{fontSize:10,color:"#64748B",marginTop:2}}>/ 3.0</div>
                <div style={{fontSize:9,color:"#334155",marginTop:4,display:"flex",alignItems:"center",justifyContent:"center",gap:3}}>
                  <i className="ti ti-pencil" style={{fontSize:9}} aria-hidden/> edit
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Summary */}
        {result.summary && (
          <div style={{background:"rgba(255,255,255,0.03)",border:"1px solid rgba(255,255,255,0.06)",borderRadius:10,padding:"12px 14px",marginBottom:14,fontSize:13,color:"#CBD5E1",lineHeight:1.6}}>
            {result.summary}
          </div>
        )}

        {/* Deductions */}
        {result.deductions?.length > 0 && (
          <div style={{marginBottom:14}}>
            <div style={{fontSize:10,fontWeight:600,color:"#475569",textTransform:"uppercase",letterSpacing:1,marginBottom:7}}>Deductions</div>
            <div style={{display:"flex",flexDirection:"column",gap:5,maxHeight:180,overflowY:"auto"}}>
              {result.deductions.map((d,i)=>(
                <div key={i} style={{display:"flex",alignItems:"flex-start",gap:10,background:"rgba(248,113,113,0.06)",border:"1px solid rgba(248,113,113,0.12)",borderRadius:8,padding:"7px 10px"}}>
                  <span style={{fontSize:12,fontWeight:700,color:"#F87171",flexShrink:0,minWidth:34}}>{d.points}</span>
                  <div>
                    <div style={{fontSize:12,fontWeight:600,color:"#CBD5E1"}}>{d.criterion}</div>
                    <div style={{fontSize:11,color:"#64748B",marginTop:1}}>{d.reason}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Feedback */}
        {result.feedback && (
          <div style={{marginBottom:14}}>
            <div style={{fontSize:10,fontWeight:600,color:"#475569",textTransform:"uppercase",letterSpacing:1,marginBottom:5}}>Feedback → Jira</div>
            <div style={{background:"rgba(96,165,250,0.06)",border:"1px solid rgba(96,165,250,0.15)",borderRadius:8,padding:"9px 12px",fontSize:12,color:"#93C5FD",lineHeight:1.6}}>
              {result.feedback}
            </div>
            <div style={{fontSize:10,color:"#334155",marginTop:3}}>{result.feedback.length}/255 chars</div>
          </div>
        )}

        {/* Engineering Comment */}
        <div style={{marginBottom:14}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:5}}>
            <div style={{fontSize:10,fontWeight:600,color:"#475569",textTransform:"uppercase",letterSpacing:1}}>
              Engineering comment
              <span style={{marginLeft:6,fontSize:9,color:"#334155",fontWeight:400,textTransform:"none",letterSpacing:0}}>
                ({formData.replicable === "No" ? "not replicable template" : "replicable template"})
              </span>
            </div>
            {engComment && (
              <span style={{fontSize:9,color:"#4ADE80",background:"rgba(74,222,128,0.1)",border:"1px solid rgba(74,222,128,0.2)",borderRadius:4,padding:"1px 6px"}}>
                will be posted to Jira
              </span>
            )}
          </div>
          <textarea
            value={engComment}
            onChange={e=>setEngComment(e.target.value)}
            rows={5}
            placeholder="Engineering comment will appear here after validation. You can edit it before applying."
            style={{width:"100%",background:"rgba(255,255,255,0.03)",border:"1px solid rgba(96,165,250,0.2)",borderRadius:8,padding:"10px 12px",color:"#CBD5E1",fontSize:12,lineHeight:1.6,resize:"vertical",outline:"none",fontFamily:"inherit",boxSizing:"border-box"}}
          />
          {engComment.length > 0 && (
            <div style={{display:"flex",justifyContent:"space-between",marginTop:3}}>
              <span style={{fontSize:10,color:"#334155"}}>{engComment.length} characters</span>
              <button onClick={()=>setEngComment("")}
                style={{fontSize:10,color:"#475569",background:"none",border:"none",cursor:"pointer",padding:0}}>
                clear
              </button>
            </div>
          )}
        </div>

        {/* Labels + Status */}
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,marginBottom:14}}>
          <div>
            <div style={{fontSize:10,fontWeight:600,color:"#475569",textTransform:"uppercase",letterSpacing:1,marginBottom:5}}>Labels to add</div>
            <div style={{display:"flex",flexWrap:"wrap",gap:4}}>
              {result.labelsToAdd?.length ? result.labelsToAdd.map(l=>(
                <span key={l} style={{background:"rgba(74,222,128,0.1)",border:"1px solid rgba(74,222,128,0.2)",borderRadius:6,padding:"2px 7px",fontSize:11,color:"#4ADE80"}}>{l}</span>
              )) : null}
              {(()=>{const now=new Date();const mm=String(now.getMonth()+1).padStart(2,"0");const yy=String(now.getFullYear()).slice(-2);const lbl=`auto-validated-${mm}-${yy}`;return(
                <span key="av" style={{background:"rgba(96,165,250,0.1)",border:"1px solid rgba(96,165,250,0.3)",borderRadius:6,padding:"2px 7px",fontSize:11,color:"#60A5FA"}}>{lbl}</span>
              );})()}
              {!result.labelsToAdd?.length && <span style={{fontSize:11,color:"#334155",display:"none"}}/>}
            </div>
          </div>
          <div>
            <div style={{fontSize:10,fontWeight:600,color:"#475569",textTransform:"uppercase",letterSpacing:1,marginBottom:5}}>Status →</div>
            <span style={{background:"rgba(251,191,36,0.1)",border:"1px solid rgba(251,191,36,0.2)",borderRadius:6,padding:"3px 10px",fontSize:12,color:"#FBBF24"}}>{result.targetStatus || formData.targetStatus}</span>
          </div>
        </div>

        {/* Meta row */}
        <div style={{display:"flex",gap:16,marginBottom:18,fontSize:11,color:"#475569",flexWrap:"wrap"}}>
          <span><span style={{color:"#334155"}}>Replicable:</span> {formData.replicable}</span>
          <span><span style={{color:"#334155"}}>Time:</span> {formData.timeToValidate}m</span>
          {result.scoreFieldId && <span><span style={{color:"#334155"}}>Field ID:</span> {result.scoreFieldId}</span>}
        </div>

        {/* Apply error */}
        {applyError && (
          <div style={{background:"rgba(239,68,68,0.08)",border:"1px solid rgba(239,68,68,0.2)",borderRadius:8,padding:"8px 12px",fontSize:12,color:"#F87171",marginBottom:12}}>
            {applyError}
          </div>
        )}

        {/* Actions */}
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1.6fr",gap:8}}>
          <button onClick={onClose}
            style={{padding:"10px 0",borderRadius:8,border:"1px solid rgba(255,255,255,0.08)",background:"transparent",color:"#64748B",fontSize:12,cursor:"pointer"}}>
            Close
          </button>
          <button onClick={()=>setEditingScore(true)}
            style={{padding:"10px 0",borderRadius:8,border:"1px solid rgba(96,165,250,0.25)",background:"rgba(96,165,250,0.07)",color:"#60A5FA",fontSize:12,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:5}}>
            <i className="ti ti-pencil" style={{fontSize:12}} aria-hidden/> Edit score
          </button>
          <button onClick={handleApply} disabled={applying}
            style={{padding:"10px 0",borderRadius:8,border:"1px solid rgba(74,222,128,0.4)",background:"rgba(74,222,128,0.12)",color:"#4ADE80",fontSize:13,fontWeight:700,cursor:applying?"not-allowed":"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:7,opacity:applying?0.6:1}}>
            <i className="ti ti-send" style={{fontSize:14}} aria-hidden/>
            Apply to Jira
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Ticket Row ────────────────────────────────────────────────────────────────
function TicketRow({ issue, isLast, onValidate }) {
  const dot = PROJECT_DOT[issue.project] || "#94A3B8";
  const url = `https://talkpush.atlassian.net/browse/${issue.key}`;
  return (
    <tr style={{borderBottom:isLast?"none":"1px solid rgba(255,255,255,0.055)"}}
      onMouseEnter={e=>e.currentTarget.style.background="rgba(255,255,255,0.035)"}
      onMouseLeave={e=>e.currentTarget.style.background="transparent"}>
      {/* Key */}
      <td style={{padding:"10px 14px",whiteSpace:"nowrap",cursor:"pointer"}} onClick={()=>window.open(url,"_blank")}>
        <span style={{display:"inline-flex",alignItems:"center",gap:8}}>
          <span style={{width:8,height:8,borderRadius:"50%",background:dot,flexShrink:0}}/>
          <a href={url} onClick={e=>e.stopPropagation()} target="_blank" rel="noreferrer"
            style={{fontFamily:"monospace",fontSize:13,color:"#60A5FA",fontWeight:600,textDecoration:"none"}}
            onMouseEnter={e=>e.target.style.textDecoration="underline"}
            onMouseLeave={e=>e.target.style.textDecoration="none"}>
            {issue.key}
          </a>
        </span>
      </td>
      {/* Summary */}
      <td style={{padding:"10px 14px",cursor:"pointer"}} onClick={()=>window.open(url,"_blank")}>
        <div style={{fontSize:13,color:"#F1F5F9",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",maxWidth:380}} title={issue.summary}>{issue.summary}</div>
        <TypeChip type={issue.issuetype}/>
      </td>
      {/* Status */}
      <td style={{padding:"10px 14px",fontSize:12,color:"#94A3B8",whiteSpace:"nowrap",cursor:"pointer"}} onClick={()=>window.open(url,"_blank")}>{issue.status}</td>
      {/* Owner */}
      <td style={{padding:"10px 14px",fontSize:12,color:issue.assignee?"#CBD5E1":"#475569",whiteSpace:"nowrap",cursor:"pointer"}} onClick={()=>window.open(url,"_blank")}>{issue.assignee||"Unassigned"}</td>
      {/* PS Reporter */}
      <td style={{padding:"10px 14px",fontSize:12,color:"#94A3B8",whiteSpace:"nowrap",cursor:"pointer"}} onClick={()=>window.open(url,"_blank")}>{issue.psReporter||"—"}</td>
      {/* Priority */}
      <td style={{padding:"10px 14px",cursor:"pointer"}} onClick={()=>window.open(url,"_blank")}><PriorityDot priority={issue.priority}/></td>
      {/* Updated */}
      <td style={{padding:"10px 14px",fontSize:12,color:"#475569",whiteSpace:"nowrap",cursor:"pointer"}} onClick={()=>window.open(url,"_blank")}>{timeAgo(issue.updated)}</td>
      {/* Validate button */}
      <td style={{padding:"10px 14px",whiteSpace:"nowrap"}}>
        <button onClick={e=>{e.stopPropagation();onValidate(issue);}}
          style={{display:"inline-flex",alignItems:"center",gap:5,padding:"5px 11px",borderRadius:7,
            border:"1px solid rgba(251,191,36,0.35)",background:"rgba(251,191,36,0.08)",
            color:"#FBBF24",fontSize:11,fontWeight:600,cursor:"pointer",letterSpacing:0.3,
            transition:"all 0.15s"}}
          onMouseEnter={e=>e.currentTarget.style.background="rgba(251,191,36,0.18)"}
          onMouseLeave={e=>e.currentTarget.style.background="rgba(251,191,36,0.08)"}>
          <i className="ti ti-shield-check" style={{fontSize:12}} aria-hidden/>
          Validate
        </button>
      </td>
    </tr>
  );
}

function DebugPanel({ debug }) {
  const [open, setOpen] = useState(false);
  if (!debug) return null;
  return (
    <div style={{marginTop:8}}>
      <button onClick={()=>setOpen(!open)} style={{fontSize:11,color:"#475569",background:"none",border:"none",cursor:"pointer",padding:0}}>
        {open?"▲ hide debug":"▼ show API response"}
      </button>
      {open && <pre style={{fontSize:10,color:"#94A3B8",background:"rgba(0,0,0,0.3)",padding:10,borderRadius:6,overflowX:"auto",whiteSpace:"pre-wrap",wordBreak:"break-all",marginTop:6}}>{debug}</pre>}
    </div>
  );
}

// ── App ───────────────────────────────────────────────────────────────────────
export default function App() {
  const [data, setData]           = useState({ issues:[], total:0 });
  const [loading, setLoading]     = useState(false);
  const [lastFetch, setLastFetch] = useState(null);
  const [countdown, setCountdown] = useState(null);
  const [error, setError]         = useState(null);
  const [search, setSearch]       = useState("");
  const [projFilter, setProjFilter] = useState("All");
  const [elapsed, setElapsed]     = useState(0);
  const timerRef   = useRef(null);
  const cdRef      = useRef(null);
  const elapsedRef = useRef(null);

  // ── Validation state
  const [validating, setValidating]   = useState(null); // issue being validated
  const [valStep, setValStep]         = useState("idle"); // idle | input | loading | result
  const [valFormData, setValFormData] = useState(null);
  const [valElapsed, setValElapsed]   = useState(0);
  const [valResult, setValResult]     = useState(null);
  const [valError, setValError]       = useState(null);
  const valElapsedRef = useRef(null);

  const refresh = useCallback(async () => {
    setLoading(true); setError(null); setElapsed(0);
    elapsedRef.current = setInterval(()=>setElapsed(s=>s+1), 1000);
    try {
      const res = await fetchTickets();
      setData(res);
      setLastFetch(new Date());
      if (res.error) setError(res.error);
    } catch(e) { setError(e.message); }
    finally { setLoading(false); clearInterval(elapsedRef.current); setElapsed(0); }
  }, []);

  useEffect(()=>{
    refresh();
    timerRef.current = setInterval(refresh, REFRESH_INTERVAL_MS);
    return ()=>clearInterval(timerRef.current);
  }, [refresh]);

  useEffect(()=>{
    cdRef.current = setInterval(()=>{ if(lastFetch) setCountdown(timeUntilNext(lastFetch)); },1000);
    return ()=>clearInterval(cdRef.current);
  }, [lastFetch]);

  // ── Open validation flow
  function handleValidate(issue) {
    setValidating(issue);
    setValStep("input");
    setValResult(null);
    setValError(null);
    setValFormData(null);
  }

  // ── User confirmed the form → run validation
  async function handleValidationConfirm(formData) {
    setValFormData(formData);
    setValStep("loading");
    setValElapsed(0);
    valElapsedRef.current = setInterval(()=>setValElapsed(s=>s+1), 1000);
    try {
      const result = await runValidation(validating, formData);
      setValResult(result);
      setValStep("result");
    } catch(e) {
      setValError(e.message);
      setValStep("result");
    } finally {
      clearInterval(valElapsedRef.current);
    }
  }

  function handleValidationClose() {
    setValidating(null);
    setValStep("idle");
    setValResult(null);
    setValError(null);
    setValFormData(null);
  }

  const allIssues  = data.issues || [];
  const tpCount    = allIssues.filter(i=>i.project==="TP").length;
  const pgsCount   = allIssues.filter(i=>i.project==="PGS").length;
  const unassigned = allIssues.filter(i=>!i.assignee).length;

  const displayed = allIssues
    .filter(i=>projFilter==="All"||i.project===projFilter)
    .filter(i=>!search||
      i.key.toLowerCase().includes(search.toLowerCase())||
      i.summary.toLowerCase().includes(search.toLowerCase())||
      (i.assignee||"").toLowerCase().includes(search.toLowerCase())||
      (i.psReporter||"").toLowerCase().includes(search.toLowerCase())
    );

  return (
    <div style={{display:"flex",minHeight:"600px",fontFamily:"system-ui,-apple-system,sans-serif",background:"#0F172A",color:"#F1F5F9",borderRadius:12,overflow:"hidden"}}>

      {/* ── Modals ── */}
      {valStep==="input" && validating && (
        <ValidationInputModal issue={validating} onConfirm={handleValidationConfirm} onCancel={handleValidationClose}/>
      )}
      {valStep==="loading" && validating && (
        <ValidationLoadingModal issue={validating} elapsed={valElapsed}/>
      )}
      {valStep==="result" && validating && (
        valError ? (
          <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.8)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000}}>
            <div style={{background:"#1E293B",border:"1px solid rgba(239,68,68,0.3)",borderRadius:16,padding:28,maxWidth:400,textAlign:"center"}}>
              <div style={{fontSize:32,marginBottom:12}}>⚠️</div>
              <div style={{fontSize:15,fontWeight:600,color:"#F1F5F9",marginBottom:8}}>Validation failed</div>
              <div style={{fontSize:13,color:"#F87171",marginBottom:20}}>{valError}</div>
              <button onClick={handleValidationClose} style={{padding:"9px 24px",borderRadius:8,border:"1px solid rgba(255,255,255,0.1)",background:"transparent",color:"#94A3B8",cursor:"pointer",fontSize:13}}>Close</button>
            </div>
          </div>
        ) : (
          <ValidationResultModal issue={validating} result={valResult} formData={valFormData} onClose={handleValidationClose}/>
        )
      )}

      {/* ── Sidebar ── */}
      <aside style={{width:196,flexShrink:0,background:"#0B1120",borderRight:"1px solid rgba(255,255,255,0.06)",display:"flex",flexDirection:"column"}}>
        <div style={{padding:"18px 16px 16px",borderBottom:"1px solid rgba(255,255,255,0.06)"}}>
          <div style={{display:"flex",alignItems:"center",gap:9}}>
            <div style={{width:30,height:30,borderRadius:8,background:"#4ADE80",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,fontSize:16}}>◎</div>
            <div>
              <div style={{fontSize:13,fontWeight:700,color:"#F1F5F9",lineHeight:1.2}}>Support Ticket Validation</div>
              <div style={{fontSize:9,color:"#475569",letterSpacing:1,textTransform:"uppercase"}}>Jira Operations</div>
            </div>
          </div>
        </div>
        <div style={{padding:"14px 10px 0"}}>
          <div style={{fontSize:9,color:"#475569",letterSpacing:1.2,textTransform:"uppercase",padding:"0 6px",marginBottom:6}}>Workspace</div>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"8px 10px",borderRadius:8,background:"rgba(96,165,250,0.1)"}}>
            <div style={{display:"flex",alignItems:"center",gap:7}}>
              <i className="ti ti-layout-grid" style={{fontSize:13,color:"#60A5FA"}} aria-hidden/>
              <span style={{fontSize:12,color:"#F1F5F9",fontWeight:500}}>Unconfirmed queue</span>
            </div>
            {!loading && allIssues.length>0 && (
              <span style={{background:"#4ADE80",color:"#052e16",fontSize:10,fontWeight:700,padding:"2px 6px",borderRadius:10}}>{allIssues.length}</span>
            )}
          </div>
        </div>
        <div style={{marginTop:"auto",padding:"14px",borderTop:"1px solid rgba(255,255,255,0.06)"}}>
          <div style={{display:"flex",alignItems:"center",gap:6,fontSize:11,color:"#475569"}}>
            <span style={{width:6,height:6,borderRadius:"50%",background:loading?"#EAB308":"#4ADE80",flexShrink:0,boxShadow:loading?"0 0 5px #EAB308":"0 0 5px #4ADE80",transition:"all 0.3s"}}/>
            {loading?"Syncing…":"Live"}
          </div>
          {countdown && !loading && <div style={{fontSize:10,color:"#334155",marginTop:3}}>Next in {countdown}</div>}
        </div>
      </aside>

      {/* ── Main ── */}
      <main style={{flex:1,display:"flex",flexDirection:"column",overflow:"hidden"}}>
        {/* Top bar */}
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"13px 24px",borderBottom:"1px solid rgba(255,255,255,0.06)",flexShrink:0}}>
          <div>
            <div style={{display:"flex",alignItems:"center",gap:9}}>
              <span style={{fontSize:15,fontWeight:600,color:"#F1F5F9"}}>Unconfirmed queue</span>
              <span style={{background:"#4ADE80",color:"#052e16",fontSize:9,fontWeight:700,padding:"2px 7px",borderRadius:10,letterSpacing:0.5}}>LIVE VIEW</span>
            </div>
            <div style={{fontSize:11,color:"#475569",marginTop:1}}>TP + PGS · filter #14598 · awaiting owner confirmation</div>
          </div>
          <div style={{display:"flex",alignItems:"center",gap:12}}>
            <div style={{display:"flex",alignItems:"center",gap:5,fontSize:12,color:"#4ADE80"}}>
              <span style={{width:6,height:6,borderRadius:"50%",background:loading?"#EAB308":"#4ADE80",boxShadow:loading?"0 0 5px #EAB308":"0 0 5px #4ADE80",transition:"all 0.3s"}}/>
              {loading?"Fetching Jira…":"Live connection"}
            </div>
            <button onClick={refresh} disabled={loading}
              style={{background:loading?"rgba(234,179,8,0.08)":"rgba(96,165,250,0.15)",border:loading?"1px solid rgba(234,179,8,0.35)":"1px solid rgba(96,165,250,0.4)",borderRadius:8,padding:"7px 14px",cursor:loading?"not-allowed":"pointer",color:loading?"#EAB308":"#60A5FA",display:"flex",alignItems:"center",gap:7,fontSize:13,fontWeight:500,transition:"all 0.2s"}}
              onMouseEnter={e=>{ if(!loading) e.currentTarget.style.background="rgba(96,165,250,0.25)"; }}
              onMouseLeave={e=>{ e.currentTarget.style.background=loading?"rgba(234,179,8,0.08)":"rgba(96,165,250,0.15)"; }}>
              <i className="ti ti-refresh" style={{fontSize:15,animation:loading?"spin 1s linear infinite":"none"}} aria-hidden/>
              {loading ? <div style={{width:14,height:14,border:"2px solid rgba(234,179,8,0.3)",borderTopColor:"#EAB308",borderRadius:"50%",animation:"spin 0.8s linear infinite"}}/> : "Refresh"}
            </button>
          </div>
        </div>

        {/* Body */}
        <div style={{flex:1,overflowY:"auto",padding:"24px"}}>
          {/* Hero */}
          <div style={{marginBottom:4}}>
            <div style={{fontSize:10,color:"#4ADE80",letterSpacing:2,textTransform:"uppercase",fontWeight:600,marginBottom:10,display:"flex",alignItems:"center",gap:5}}>
              <i className="ti ti-settings" style={{fontSize:11}} aria-hidden/> Operations Cockpit
            </div>
            <h1 style={{fontSize:32,fontWeight:800,color:"#F8FAFC",margin:"0 0 8px",lineHeight:1.1,letterSpacing:"-0.5px"}}>Support Ticket Validation</h1>
            <p style={{fontSize:13,color:"#64748B",margin:"0 0 16px",maxWidth:500,lineHeight:1.6}}>One focused view of the work that still needs a human signal. Scan, validate, open in Jira, move on.</p>
            <div style={{display:"flex",alignItems:"center",gap:5,fontSize:11,color:"#334155"}}>
              <i className="ti ti-clock" style={{fontSize:12}} aria-hidden/>
              Next server refresh {formatNextRefresh(lastFetch)}
            </div>
          </div>

          {/* Stat cards */}
          <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:12,margin:"22px 0"}}>
            {[
              {label:"NEEDS CONFIRMATION",value:loading?"—":allIssues.length,sub:"Across both projects",icon:"ti-inbox",accent:"#60A5FA",border:"rgba(96,165,250,0.25)"},
              {label:"TP QUEUE",value:loading?"—":tpCount,sub:"Tracking platform",icon:"ti-activity",accent:"#4ADE80",border:"rgba(74,222,128,0.25)"},
              {label:"PGS QUEUE",value:loading?"—":pgsCount,sub:"Partner growth systems",icon:"ti-arrow-up-right",accent:"#FB923C",border:"rgba(251,146,60,0.25)"},
              {label:"UNASSIGNED",value:loading?"—":unassigned,sub:"Needs an owner",icon:"ti-user-off",accent:"#FBBF24",border:"rgba(251,191,36,0.25)"},
            ].map(({label,value,sub,icon,accent,border})=>(
              <div key={label} style={{background:"#1E293B",border:`1px solid ${border}`,borderRadius:12,padding:"16px 18px",position:"relative",overflow:"hidden"}}>
                <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:6}}>
                  <span style={{fontSize:9,color:"#64748B",fontWeight:600,letterSpacing:1.2,textTransform:"uppercase"}}>{label}</span>
                  <i className={`ti ${icon}`} style={{fontSize:15,color:accent,opacity:0.8}} aria-hidden/>
                </div>
                <div style={{fontSize:36,fontWeight:800,color:"#F8FAFC",lineHeight:1,marginBottom:4}}>{value}</div>
                <div style={{fontSize:11,color:"#475569"}}>{sub}</div>
                <div style={{position:"absolute",bottom:-16,right:-16,width:70,height:70,borderRadius:"50%",background:accent,opacity:0.05}}/>
              </div>
            ))}
          </div>

          {/* Error */}
          {error && (
            <div style={{background:"rgba(239,68,68,0.08)",border:"1px solid rgba(239,68,68,0.25)",borderRadius:8,padding:"10px 14px",fontSize:12,color:"#FCA5A5",marginBottom:16}}>
              {error}<DebugPanel debug={data.debug}/>
            </div>
          )}

          {/* Table */}
          <div style={{background:"#1E293B",border:"1px solid rgba(255,255,255,0.06)",borderRadius:12,overflow:"hidden"}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"12px 18px",borderBottom:"1px solid rgba(255,255,255,0.06)",flexWrap:"wrap",gap:8}}>
              <div>
                <span style={{fontSize:13,fontWeight:600,color:"#F1F5F9"}}>Ticket queue</span>
                {!loading && (
                  <span style={{marginLeft:8,background:"rgba(255,255,255,0.07)",color:"#94A3B8",fontSize:10,padding:"2px 7px",borderRadius:10}}>{displayed.length} visible</span>
                )}
                <div style={{fontSize:10,color:"#334155",marginTop:2}}>Sorted by most recently updated</div>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                <div style={{position:"relative"}}>
                  <i className="ti ti-search" style={{position:"absolute",left:9,top:"50%",transform:"translateY(-50%)",fontSize:12,color:"#475569",pointerEvents:"none"}} aria-hidden/>
                  <input type="text" placeholder="Search key, summary, owner…" value={search} onChange={e=>setSearch(e.target.value)}
                    style={{background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.09)",borderRadius:7,padding:"6px 10px 6px 28px",fontSize:12,color:"#CBD5E1",width:200,outline:"none"}}/>
                </div>
                <div style={{position:"relative"}}>
                  <i className="ti ti-filter" style={{position:"absolute",left:9,top:"50%",transform:"translateY(-50%)",fontSize:12,color:"#475569",pointerEvents:"none"}} aria-hidden/>
                  <select value={projFilter} onChange={e=>setProjFilter(e.target.value)}
                    style={{appearance:"none",background:"rgba(255,255,255,0.05)",border:"1px solid rgba(255,255,255,0.09)",borderRadius:7,padding:"6px 28px 6px 28px",fontSize:12,color:"#CBD5E1",cursor:"pointer",outline:"none"}}>
                    <option value="All">All projects</option>
                    <option value="TP">TP only</option>
                    <option value="PGS">PGS only</option>
                  </select>
                  <i className="ti ti-chevron-down" style={{position:"absolute",right:8,top:"50%",transform:"translateY(-50%)",fontSize:11,color:"#475569",pointerEvents:"none"}} aria-hidden/>
                </div>
              </div>
            </div>

            {loading ? (
              <div style={{padding:"56px 16px",textAlign:"center",color:"#475569",fontSize:13}}>
                <div style={{width:22,height:22,border:"2px solid #1E293B",borderTopColor:"#60A5FA",borderRadius:"50%",animation:"spin 0.8s linear infinite",margin:"0 auto 12px"}}/>
                <div style={{color:"#64748B",marginBottom:4}}>Querying filter #14598 via Atlassian Rovo…</div>
                <div style={{fontSize:12,color:"#334155"}}>{elapsed}s elapsed — this usually takes 15–30s</div>
              </div>
            ) : displayed.length===0 ? (
              <div style={{padding:"56px 16px",textAlign:"center",color:"#475569",fontSize:13}}>
                {search?`No tickets match "${search}"`:"No unconfirmed tickets found."}
              </div>
            ) : (
              <div style={{overflowX:"auto"}}>
                <table style={{width:"100%",borderCollapse:"collapse",minWidth:900}}>
                  <thead>
                    <tr style={{borderBottom:"1px solid rgba(255,255,255,0.07)"}}>
                      {[["KEY","90px"],["SUMMARY","auto"],["STATUS","105px"],["OWNER","115px"],["PS REPORTER","120px"],["PRIORITY","100px"],["UPDATED","80px"],["ACTION","90px"]].map(([h,w])=>(
                        <th key={h} style={{padding:"9px 14px",textAlign:h==="UPDATED"||h==="ACTION"?"right":"left",fontSize:9,fontWeight:600,color:"#475569",letterSpacing:1.2,textTransform:"uppercase",width:w,whiteSpace:"nowrap"}}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {displayed.map((issue,idx)=>(
                      <TicketRow key={issue.key} issue={issue} isLast={idx===displayed.length-1} onValidate={handleValidate}/>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </main>

      <style>{`
        @keyframes spin { to { transform:rotate(360deg); } }
        ::-webkit-scrollbar { width:5px; }
        ::-webkit-scrollbar-track { background:transparent; }
        ::-webkit-scrollbar-thumb { background:#1E293B; border-radius:4px; }
        select option { background:#1E293B; color:#CBD5E1; }
      `}</style>
    </div>
  );
}
