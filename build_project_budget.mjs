import fs from "node:fs/promises";
import path from "node:path";
import { SpreadsheetFile, Workbook } from "@oai/artifact-tool";

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const intakePath = path.resolve(arg("--intake", "project-intake.json"));
const requestedOutput = arg("--output-dir");
const intake = JSON.parse(await fs.readFile(intakePath, "utf8"));
const outputDir = path.resolve(requestedOutput || path.join("outputs", intake.project.id));
const previewDir = path.join(outputDir, "previews");
await fs.mkdir(previewDir, { recursive: true });
await fs.copyFile(intakePath, path.join(outputDir, "project-intake.json"));

const allowedArchetypes = new Set(["commerce", "saas_b2b", "app_growth", "event_brand", "custom"]);
const pricingModels = new Set(["per_input", "per_thousand_input", "per_outcome", "percent_outcome_value", "fixed"]);
const statuses = new Set(["verified", "assumed", "derived", "gap"]);

function fail(message) { throw new Error(message); }
function sum(values) { return values.reduce((a, b) => a + b, 0); }
function round(value, digits = 6) { return Number(value.toFixed(digits)); }
function hex(value, fallback) { return /^#[0-9A-Fa-f]{6}$/.test(value || "") ? value : fallback; }
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
}

if (intake.schema_version !== "2.0") fail("schema_version must be 2.0");
if (!allowedArchetypes.has(intake.project.archetype)) fail("Unsupported project archetype");
if (!(intake.objective.target_value > 0)) fail("objective.target_value must be positive");
if (!Array.isArray(intake.funnel.stages) || !intake.funnel.stages.length) fail("At least one funnel stage is required");
if (!Array.isArray(intake.acquisition_channels) || !intake.acquisition_channels.length) fail("At least one acquisition channel is required");

const stages = [...intake.funnel.stages].sort((a, b) => a.order - b.order);
const stageIndex = new Map(stages.map((s, i) => [s.id, i]));
if (!stageIndex.has(intake.funnel.outcome_stage_id)) fail("outcome_stage_id is not in funnel stages");
if (stageIndex.get(intake.funnel.outcome_stage_id) !== stages.length - 1) fail("outcome stage must be the last stage");
for (let i = 0; i < stages.length - 1; i++) {
  if (!(stages[i].conversion_to_next > 0 && stages[i].conversion_to_next <= 1)) fail(`Invalid conversion at stage ${stages[i].id}`);
}
const shareTotal = sum(intake.acquisition_channels.map(x => x.outcome_share));
if (Math.abs(shareTotal - 1) > 0.000001) fail(`Channel outcome_share must sum to 1; got ${shareTotal}`);
for (const ch of intake.acquisition_channels) {
  if (!stageIndex.has(ch.entry_stage_id)) fail(`Unknown entry_stage_id for ${ch.id}`);
  if (!pricingModels.has(ch.pricing_model)) fail(`Unknown pricing model for ${ch.id}`);
  if (!statuses.has(ch.status)) fail(`Unknown status for ${ch.id}`);
}

function compositeConversion(entryStageId) {
  const start = stageIndex.get(entryStageId);
  if (start === stages.length - 1) return 1;
  return stages.slice(start, -1).reduce((p, s) => p * s.conversion_to_next, 1);
}
function channelCalc(ch) {
  const globalConversion = compositeConversion(ch.entry_stage_id);
  const effectiveConversion = ch.conversion_override ?? globalConversion;
  const allocatedOutcomes = intake.objective.target_value * ch.outcome_share;
  const requiredInput = allocatedOutcomes / effectiveConversion;
  const billableInput = requiredInput * ch.paid_fraction;
  let theoreticalSpend = 0;
  if (ch.pricing_model === "per_input") theoreticalSpend = billableInput * ch.unit_cost;
  if (ch.pricing_model === "per_thousand_input") theoreticalSpend = billableInput / 1000 * ch.unit_cost;
  if (ch.pricing_model === "per_outcome") theoreticalSpend = allocatedOutcomes * ch.unit_cost;
  if (ch.pricing_model === "percent_outcome_value") theoreticalSpend = allocatedOutcomes * (intake.objective.value_per_outcome || 0) * ch.unit_cost;
  if (ch.pricing_model === "fixed") theoreticalSpend = ch.unit_cost;
  const operatingSpend = ch.planned_spend === null ? theoreticalSpend : ch.planned_spend;
  return {...ch, global_conversion: globalConversion, effective_conversion: effectiveConversion, allocated_outcomes: allocatedOutcomes, required_input: requiredInput, billable_input: billableInput, theoretical_spend: theoreticalSpend, operating_spend: operatingSpend};
}
const channelResults = intake.acquisition_channels.map(channelCalc);
const theoreticalAcquisition = sum(channelResults.map(x => x.theoretical_spend));
const operatingAcquisition = sum(channelResults.map(x => x.operating_spend));
const fixedCosts = sum((intake.budget_lines || []).map(x => x.amount));
const staffingCosts = sum((intake.staffing || []).map(x => x.fte_months / 12 * x.annual_loaded_cost));
const formulaFloor = theoreticalAcquisition + fixedCosts + staffingCosts;
const basePlan = operatingAcquisition + fixedCosts + staffingCosts;
const contingencyAmount = intake.contingency.mode === "fixed_amount" ? intake.contingency.value : basePlan * intake.contingency.value;
const ceiling = basePlan + contingencyAmount;
const targetMonetary = intake.objective.value_per_outcome == null ? null : intake.objective.target_value * intake.objective.value_per_outcome;

const funnelResults = stages.map((stage, i) => {
  const downstream = stages.slice(i, -1);
  const conversion = downstream.length ? downstream.reduce((p, s) => p * s.conversion_to_next, 1) : 1;
  return {...stage, required_volume: intake.objective.target_value / conversion};
});
const scenarios = [
  {id:"A", name:"Formula floor", total:formulaFloor, role:"Formula-derived acquisition plus fixed and staffing costs.", contingency:0},
  {id:"B", name:"Operating plan", total:basePlan, role:"Planned channel spend plus fixed and staffing costs.", contingency:0},
  {id:"C", name:"Plan + contingency", total:ceiling, role:"Operating plan plus separately authorized contingency.", contingency:contingencyAmount}
];

const output = {
  schema_version: "2.0",
  project: {id:intake.project.id, name:intake.project.name, archetype:intake.project.archetype, currency:intake.project.currency},
  objective: {
    primary_metric:intake.objective.primary_metric,
    target_value:intake.objective.target_value,
    unit:intake.objective.unit,
    value_per_outcome:intake.objective.value_per_outcome,
    target_value_monetary:targetMonetary
  },
  funnel: funnelResults.map(x => ({id:x.id, name:x.name, required_volume:round(x.required_volume), conversion_to_next:x.conversion_to_next, status:x.status})),
  channels: channelResults.map(x => ({
    id:x.id, name:x.name, market:x.market, allocated_outcomes:round(x.allocated_outcomes),
    effective_conversion:round(x.effective_conversion), required_input:round(x.required_input),
    billable_input:round(x.billable_input), theoretical_spend:round(x.theoretical_spend),
    operating_spend:round(x.operating_spend), status:x.status
  })),
  budget: {
    theoretical_acquisition:round(theoreticalAcquisition),
    operating_acquisition:round(operatingAcquisition),
    fixed_costs:round(fixedCosts),
    staffing:round(staffingCosts),
    formula_floor:round(formulaFloor),
    base_operating_plan:round(basePlan),
    cost_per_outcome:round(basePlan / intake.objective.target_value),
    budget_to_target_value:targetMonetary ? round(basePlan / targetMonetary) : null
  },
  scenarios: scenarios.map(x => ({...x, total:round(x.total), contingency:round(x.contingency)})),
  contingency: {amount:round(contingencyAmount), included_in_base:false, authorized:intake.contingency.authorized, triggers:intake.contingency.triggers},
  risks: intake.risks || [],
  approvals: {gate_G1:intake.approvals.gate_G1, gate_G2:intake.approvals.gate_G2, gate_G3_external:intake.approvals.gate_G3_external},
  status: intake.approvals.gate_G2 ? "approved-internal" : "decision-ready-not-approved"
};

const workbook = Workbook.create();
workbook.comments.setSelf({displayName: "User"});
const summary = workbook.worksheets.add("Summary");
const assumptions = workbook.worksheets.add("Assumptions");
const funnel = workbook.worksheets.add("Funnel");
const channels = workbook.worksheets.add("Channel_Model");
const fixed = workbook.worksheets.add("Fixed_Costs");
const staffing = workbook.worksheets.add("Staffing");
const scenarioSheet = workbook.worksheets.add("Scenarios");
const checks = workbook.worksheets.add("Checks");
const sources = workbook.worksheets.add("Sources");

const ink = "#282423", paper = "#F9F8F3", white = "#FFFFFF", red = hex(intake.project.brand?.primary_color, "#C92424"), accent = hex(intake.project.brand?.accent_color, "#FFD34F"), blue = "#8FD3F4", green = "#BAE186", pink = "#FFBACA", line = "#E6E0D4";
const currencyFormat = `"${intake.project.currency} "#,##0`;
const unitCostFormat = `"${intake.project.currency} "#,##0.00`;
const title = (sheet, heading, subheading, endCol = "I") => {
  sheet.showGridLines = false;
  sheet.getRange(`A1:${endCol}1`).merge();
  sheet.getRange("A1").values = [[heading]];
  sheet.getRange("A1").format = {fill:red,font:{bold:true,color:white,fontSize:20},verticalAlignment:"center"};
  sheet.getRange("A1").format.rowHeight = 34;
  sheet.getRange(`A2:${endCol}2`).merge();
  sheet.getRange("A2").values = [[subheading]];
  sheet.getRange("A2").format = {fill:paper,font:{color:ink,fontSize:10},wrapText:true};
  sheet.getRange("A2").format.rowHeight = 28;
};
const header = range => range.format = {fill:ink,font:{bold:true,color:white},borders:{preset:"outside",style:"thin",color:ink},wrapText:true};
const inputFill = range => range.format = {fill:"#FFF3C4",font:{color:ink},borders:{preset:"inside",style:"thin",color:line}};
const body = range => range.format = {font:{color:ink},borders:{preset:"inside",style:"thin",color:line}};

title(assumptions, `${intake.project.name} — Model Assumptions`, "Yellow cells are document-derived or human-approved inputs. Formula cells remain auditable.", "F");
assumptions.getRange("A4:B16").values = [
  ["Field","Value"],
  ["Project ID", intake.project.id],
  ["Project name", intake.project.name],
  ["Archetype", intake.project.archetype],
  ["Period", `${intake.project.period.start} to ${intake.project.period.end}`],
  ["Currency", intake.project.currency],
  ["Objective target", intake.objective.target_value],
  ["Value per outcome", intake.objective.value_per_outcome ?? 0],
  ["Target monetary value", null],
  ["", ""],
  ["Contingency mode", intake.contingency.mode],
  ["Contingency value", intake.contingency.value],
  ["G1 driver lock", intake.approvals.gate_G1 ? "YES" : "NO"]
];
assumptions.getRange("B12").formulas = [["=B10*B11"]];
header(assumptions.getRange("A4:B4"));
inputFill(assumptions.getRange("B5:B11"));
body(assumptions.getRange("A5:B16"));
assumptions.getRange("B10:B12").format.numberFormat = "#,##0.00";
assumptions.getRange("B15").format.numberFormat = intake.contingency.mode === "percent_base" ? "0.0%" : currencyFormat;
assumptions.getRange("A:A").format.columnWidth = 24;
assumptions.getRange("B:B").format.columnWidth = 46;
workbook.comments.addThread({cell: assumptions.getRange("B10")}, `Source claim: ${intake.objective.claim_id || "not supplied"} | Extracted from: ${intake.project.source_documents.map(x => x.path).join("; ")}`);

title(funnel, "Funnel Back-calculation", "The objective is back-solved through the ordered conversion stages.", "G");
funnel.getRange("A4:G4").values = [["Stage ID","Stage","Order","Conversion to next","Required volume","Status","Claim ID"]];
header(funnel.getRange("A4:G4"));
const funnelStart = 5;
stages.forEach((s, i) => {
  const r = funnelStart + i;
  funnel.getRange(`A${r}:G${r}`).values = [[s.id,s.name,s.order,s.conversion_to_next,s.id === intake.funnel.outcome_stage_id ? null : null,s.status,s.claim_id || ""]];
  if (i === stages.length - 1) funnel.getRange(`E${r}`).formulas = [["='Assumptions'!$B$10"]];
  else funnel.getRange(`E${r}`).formulas = [[`=E${r + 1}/D${r}`]];
});
body(funnel.getRange(`A5:G${funnelStart + stages.length - 1}`));
inputFill(funnel.getRange(`D5:D${funnelStart + stages.length - 2}`));
funnel.getRange(`D5:D${funnelStart + stages.length - 2}`).format.numberFormat = "0.0%";
funnel.getRange(`E5:E${funnelStart + stages.length - 1}`).format.numberFormat = "#,##0";
funnel.freezePanes.freezeRows(4);
["A","B","C","D","E","F","G"].forEach((col,i)=>funnel.getRange(`${col}:${col}`).format.columnWidth=[18,24,10,18,18,14,18][i]);

title(channels, "Channel Acquisition Model", "Outcome allocation × funnel conversion × pricing model. Planned spend overrides formula spend only when explicitly supplied.", "R");
channels.getRange("A4:R4").values = [["Channel ID","Channel","Market","Outcome share","Allocated outcomes","Entry stage","Global conversion","Override","Effective conversion","Required input","Paid fraction","Billable input","Pricing model","Unit cost","Formula spend","Planned spend","Operating spend","Status"]];
header(channels.getRange("A4:R4"));
const channelStart = 5;
const stageRows = new Map(stages.map((s,i)=>[s.id,funnelStart+i]));
intake.acquisition_channels.forEach((ch,i)=>{
  const r = channelStart+i;
  channels.getRange(`A${r}:R${r}`).values = [[ch.id,ch.name,ch.market,ch.outcome_share,null,ch.entry_stage_id,null,ch.conversion_override,null,null,ch.paid_fraction,null,ch.pricing_model,ch.unit_cost,null,ch.planned_spend,null,ch.status]];
  channels.getRange(`E${r}`).formulas = [[`='Assumptions'!$B$10*D${r}`]];
  const startIndex = stageIndex.get(ch.entry_stage_id);
  const globalFormula = startIndex === stages.length-1 ? "=1" : `=PRODUCT('Funnel'!$D$${stageRows.get(ch.entry_stage_id)}:$D$${funnelStart+stages.length-2})`;
  channels.getRange(`G${r}`).formulas = [[globalFormula]];
  channels.getRange(`I${r}`).formulas = [[`=IF(H${r}>0,H${r},G${r})`]];
  channels.getRange(`J${r}`).formulas = [[`=IF(I${r}>0,E${r}/I${r},0)`]];
  channels.getRange(`L${r}`).formulas = [[`=J${r}*K${r}`]];
  channels.getRange(`O${r}`).formulas = [[`=IF(M${r}="per_input",L${r}*N${r},IF(M${r}="per_thousand_input",L${r}/1000*N${r},IF(M${r}="per_outcome",E${r}*N${r},IF(M${r}="percent_outcome_value",E${r}*'Assumptions'!$B$11*N${r},N${r}))))`]];
  channels.getRange(`Q${r}`).formulas = [[`=IF(ISBLANK(P${r}),O${r},P${r})`]];
});
const channelEnd = channelStart + intake.acquisition_channels.length - 1;
const channelTotal = channelEnd + 1;
channels.getRange(`A${channelTotal}:R${channelTotal}`).values = [["TOTAL","","",null,null,"",null,null,null,null,null,null,"",null,null,null,null,""]];
channels.getRange(`D${channelTotal}`).formulas = [[`=SUM(D${channelStart}:D${channelEnd})`]];
channels.getRange(`E${channelTotal}`).formulas = [[`=SUM(E${channelStart}:E${channelEnd})`]];
channels.getRange(`O${channelTotal}`).formulas = [[`=SUM(O${channelStart}:O${channelEnd})`]];
channels.getRange(`Q${channelTotal}`).formulas = [[`=SUM(Q${channelStart}:Q${channelEnd})`]];
body(channels.getRange(`A5:R${channelEnd}`));
inputFill(channels.getRange(`D5:D${channelEnd}`));
inputFill(channels.getRange(`H5:H${channelEnd}`));
inputFill(channels.getRange(`K5:K${channelEnd}`));
inputFill(channels.getRange(`M5:P${channelEnd}`));
channels.getRange(`A${channelTotal}:R${channelTotal}`).format = {fill:ink,font:{bold:true,color:white}};
channels.getRange(`D5:D${channelTotal}`).format.numberFormat = "0.0%";
channels.getRange(`G5:I${channelEnd}`).format.numberFormat = "0.00%";
channels.getRange(`K5:K${channelEnd}`).format.numberFormat = "0.0%";
channels.getRange(`E5:E${channelTotal}`).format.numberFormat = "#,##0";
channels.getRange(`J5:J${channelEnd}`).format.numberFormat = "#,##0";
channels.getRange(`L5:L${channelEnd}`).format.numberFormat = "#,##0";
channels.getRange(`N5:N${channelEnd}`).format.numberFormat = unitCostFormat;
channels.getRange(`O5:Q${channelTotal}`).format.numberFormat = currencyFormat;
channels.freezePanes.freezeRows(4);
const channelWidths={A:18,B:30,C:20,D:14,E:18,F:15,G:16,H:13,I:17,J:16,K:13,L:16,M:24,N:16,O:18,P:18,Q:18,R:14};
Object.entries(channelWidths).forEach(([col,width])=>channels.getRange(`${col}:${col}`).format.columnWidth=width);

title(fixed, "Fixed Marketing Costs", "Non-acquisition budget lines extracted from the requirements.", "F");
fixed.getRange("A4:F4").values = [["ID","Category","Period","Market","Amount","Status"]];
header(fixed.getRange("A4:F4"));
const fixedStart=5;
(intake.budget_lines||[]).forEach((x,i)=>fixed.getRange(`A${fixedStart+i}:F${fixedStart+i}`).values=[[x.id,x.category,x.period,x.market,x.amount,x.status]]);
const fixedEnd=Math.max(fixedStart,fixedStart+(intake.budget_lines||[]).length-1);
const fixedTotal=fixedEnd+1;
if (!(intake.budget_lines||[]).length) fixed.getRange("A5:F5").values=[["none","None","","",0,"derived"]];
fixed.getRange(`A${fixedTotal}:F${fixedTotal}`).values=[["TOTAL","","","",null,""]];
fixed.getRange(`E${fixedTotal}`).formulas=[[`=SUM(E${fixedStart}:E${fixedEnd})`]];
body(fixed.getRange(`A5:F${fixedEnd}`)); inputFill(fixed.getRange(`E5:E${fixedEnd}`)); fixed.getRange(`A${fixedTotal}:F${fixedTotal}`).format={fill:ink,font:{bold:true,color:white}}; fixed.getRange(`E5:E${fixedTotal}`).format.numberFormat=currencyFormat;
fixed.getRange("A:A").format.columnWidth=12; fixed.getRange("B:B").format.columnWidth=34; fixed.getRange("C:D").format.columnWidth=18; fixed.getRange("E:E").format.columnWidth=18; fixed.getRange("F:F").format.columnWidth=14;

title(staffing, "Marketing Staffing", "FTE-months ÷ 12 × annual loaded cost.", "G");
staffing.getRange("A4:G4").values=[["ID","Role","Period","FTE months","Annual loaded cost","Cost","Status"]];
header(staffing.getRange("A4:G4"));
const staffStart=5;
(intake.staffing||[]).forEach((x,i)=>{
  const r=staffStart+i; staffing.getRange(`A${r}:G${r}`).values=[[x.id,x.role,x.period,x.fte_months,x.annual_loaded_cost,null,x.status]]; staffing.getRange(`F${r}`).formulas=[[`=D${r}/12*E${r}`]];
});
const staffEnd=Math.max(staffStart,staffStart+(intake.staffing||[]).length-1);
const staffTotal=staffEnd+1;
if (!(intake.staffing||[]).length) staffing.getRange("A5:G5").values=[["none","None","",0,0,0,"derived"]];
staffing.getRange(`A${staffTotal}:G${staffTotal}`).values=[["TOTAL","","",null,null,null,""]];
staffing.getRange(`D${staffTotal}`).formulas=[[`=SUM(D${staffStart}:D${staffEnd})`]];
staffing.getRange(`F${staffTotal}`).formulas=[[`=SUM(F${staffStart}:F${staffEnd})`]];
body(staffing.getRange(`A5:G${staffEnd}`)); inputFill(staffing.getRange(`D5:E${staffEnd}`)); staffing.getRange(`A${staffTotal}:G${staffTotal}`).format={fill:ink,font:{bold:true,color:white}}; staffing.getRange(`D5:D${staffTotal}`).format.numberFormat="0.0"; staffing.getRange(`E5:F${staffTotal}`).format.numberFormat=currencyFormat;
staffing.getRange("A:A").format.columnWidth=12; staffing.getRange("B:B").format.columnWidth=32; staffing.getRange("C:C").format.columnWidth=14; staffing.getRange("D:D").format.columnWidth=14; staffing.getRange("E:E").format.columnWidth=22; staffing.getRange("F:F").format.columnWidth=18; staffing.getRange("G:G").format.columnWidth=14;

title(scenarioSheet, "Budget Scenarios", "A uses formula acquisition; B uses explicit operating plan; C keeps contingency outside the base plan.", "I");
scenarioSheet.getRange("A4:I4").values=[["ID","Scenario","Acquisition","Fixed","Staffing","Contingency","Total","Budget / target value","Cost / outcome"]];
header(scenarioSheet.getRange("A4:I4"));
scenarioSheet.getRange("A5:B7").values=[["A","Formula floor"],["B","Operating plan"],["C","Plan + contingency"]];
scenarioSheet.getRange("C5").formulas=[[`='Channel_Model'!$O$${channelTotal}`]];
scenarioSheet.getRange("C6:C7").formulas=[[`='Channel_Model'!$Q$${channelTotal}`],[`='Channel_Model'!$Q$${channelTotal}`]];
scenarioSheet.getRange("D5:D7").formulas=[[ `='Fixed_Costs'!$E$${fixedTotal}` ],[ `='Fixed_Costs'!$E$${fixedTotal}` ],[ `='Fixed_Costs'!$E$${fixedTotal}` ]];
scenarioSheet.getRange("E5:E7").formulas=[[ `='Staffing'!$F$${staffTotal}` ],[ `='Staffing'!$F$${staffTotal}` ],[ `='Staffing'!$F$${staffTotal}` ]];
scenarioSheet.getRange("F5:F6").values=[[0],[0]];
scenarioSheet.getRange("F7").formulas=[[`=IF('Assumptions'!$B$14="fixed_amount",'Assumptions'!$B$15,G6*'Assumptions'!$B$15)`]];
scenarioSheet.getRange("G5").formulas=[["=SUM(C5:F5)"]]; scenarioSheet.getRange("G6").formulas=[["=SUM(C6:F6)"]]; scenarioSheet.getRange("G7").formulas=[["=SUM(C7:F7)"]];
scenarioSheet.getRange("H5:H7").formulas=[["=IF('Assumptions'!$B$12>0,G5/'Assumptions'!$B$12,0)"],["=IF('Assumptions'!$B$12>0,G6/'Assumptions'!$B$12,0)"],["=IF('Assumptions'!$B$12>0,G7/'Assumptions'!$B$12,0)"]];
scenarioSheet.getRange("I5:I7").formulas=[["=G5/'Assumptions'!$B$10"],["=G6/'Assumptions'!$B$10"],["=G7/'Assumptions'!$B$10"]];
body(scenarioSheet.getRange("A5:I7")); scenarioSheet.getRange("A6:I6").format.fill=accent; scenarioSheet.getRange("C5:G7").format.numberFormat=currencyFormat; scenarioSheet.getRange("H5:H7").format.numberFormat="0.0%"; scenarioSheet.getRange("I5:I7").format.numberFormat=currencyFormat;
const scenarioWidths={A:8,B:28,C:18,D:16,E:16,F:18,G:18,H:20,I:18}; Object.entries(scenarioWidths).forEach(([col,width])=>scenarioSheet.getRange(`${col}:${col}`).format.columnWidth=width);

title(checks, "Model Checks", "Calculation PASS is separate from human budget approval.", "E");
checks.getRange("A4:E4").values=[["Check","Actual","Expected","Delta","Status"]];
header(checks.getRange("A4:E4"));
checks.getRange("A5:A11").values=[["Channel outcome shares"],["Objective target positive"],["Invalid effective conversion"],["Formula floor nonnegative"],["Base plan nonnegative"],["Contingency excluded from base"],["G2 budget decision"]];
checks.getRange("B5").formulas=[[`='Channel_Model'!$D$${channelTotal}`]];
checks.getRange("B6").formulas=[["='Assumptions'!$B$10"]];
checks.getRange("B7").formulas=[[`=COUNTIF('Channel_Model'!$I$${channelStart}:$I$${channelEnd},"<=0")`]];
checks.getRange("B8").formulas=[["='Scenarios'!$G$5"]];
checks.getRange("B9").formulas=[["='Scenarios'!$G$6"]];
checks.getRange("B10:B11").values=[[intake.contingency.included_in_base ? 1 : 0],[intake.approvals.gate_G2 ? 1 : 0]];
checks.getRange("C5:C11").values=[[1],[1],[0],[0],[0],[0],[1]];
checks.getRange("D5").formulas=[["=ABS(B5-C5)"]];
checks.getRange("D6").formulas=[["=IF(B6>0,0,1)"]];
checks.getRange("D7").formulas=[["=ABS(B7-C7)"]];
checks.getRange("D8").formulas=[["=IF(B8>=0,0,1)"]];
checks.getRange("D9").formulas=[["=IF(B9>=0,0,1)"]];
checks.getRange("D10:D11").formulas=[["=ABS(B10-C10)"],["=ABS(B11-C11)"]];
checks.getRange("E5:E10").formulas=[["=IF(D5<0.000001,\"PASS\",\"FAIL\")"],["=IF(D6=0,\"PASS\",\"FAIL\")"],["=IF(D7=0,\"PASS\",\"FAIL\")"],["=IF(D8=0,\"PASS\",\"FAIL\")"],["=IF(D9=0,\"PASS\",\"FAIL\")"],["=IF(D10=0,\"PASS\",\"FAIL\")"]];
checks.getRange("E11").formulas=[["=IF(B11=1,\"APPROVED\",\"PENDING\")"]];
body(checks.getRange("A5:E11")); checks.getRange("B5:D11").format.numberFormat="0.0000"; checks.getRange("A:A").format.columnWidth=36; checks.getRange("B:D").format.columnWidth=20; checks.getRange("E:E").format.columnWidth=18;
checks.getRange("E5:E10").conditionalFormats.add("containsText",{text:"FAIL",format:{fill:"#FECACA",font:{bold:true,color:"#991B1B"}}});
checks.getRange("E5:E11").conditionalFormats.add("containsText",{text:"PASS",format:{fill:"#DCFCE7",font:{bold:true,color:"#166534"}}});

title(sources, "Evidence Register", "Status vocabulary: verified / assumed / derived / gap.", "I");
sources.getRange("A4:I4").values=[["Claim ID","Claim","Value","Unit","Source","Status","Owner","Expiry","Notes"]];
header(sources.getRange("A4:I4"));
const evidence=intake.evidence_register||[];
if (evidence.length) sources.getRangeByIndexes(4,0,evidence.length,9).values=evidence.map(x=>[x.claim_id,x.claim,String(x.value??""),x.unit,x.source,x.status,x.owner,x.expiry,x.notes||""]);
else sources.getRange("A5:I5").values=[["GAP-001","No evidence record supplied","","","","gap","Project owner","G1","Populate from source documents"]];
body(sources.getRange(`A5:I${4+Math.max(1,evidence.length)}`)); sources.freezePanes.freezeRows(4);
sources.getRange("A:A").format.columnWidth=16; sources.getRange("B:B").format.columnWidth=28; sources.getRange("C:C").format.columnWidth=18; sources.getRange("D:D").format.columnWidth=20; sources.getRange("E:E").format.columnWidth=44; sources.getRange("F:F").format.columnWidth=14; sources.getRange("G:H").format.columnWidth=22; sources.getRange("I:I").format.columnWidth=32;

title(summary, intake.project.brand?.report_name || `${intake.project.name} — Marketing Budget Decision`, `${intake.project.archetype} · ${intake.project.period.start} to ${intake.project.period.end} · ${intake.approvals.gate_G2 ? "APPROVED INTERNAL" : "SAMPLE / NOT APPROVED"}`, "J");
summary.getRange("A4:H4").values=[["Objective","Target value","Base plan","Cost / outcome","Formula floor","Contingency","Ceiling","G2"]];
header(summary.getRange("A4:H4"));
summary.getRange("A5").values=[[intake.objective.primary_metric]];
summary.getRange("B5").formulas=[["='Assumptions'!$B$10"]];
summary.getRange("C5").formulas=[["='Scenarios'!$G$6"]];
summary.getRange("D5").formulas=[["='Scenarios'!$I$6"]];
summary.getRange("E5").formulas=[["='Scenarios'!$G$5"]];
summary.getRange("F5").formulas=[["='Scenarios'!$F$7"]];
summary.getRange("G5").formulas=[["='Scenarios'!$G$7"]];
summary.getRange("H5").values=[[intake.approvals.gate_G2 ? "APPROVED" : "PENDING"]];
summary.getRange("A5:H5").format={fill:accent,font:{bold:true,color:ink,fontSize:14},borders:{preset:"outside",style:"medium",color:ink}};
summary.getRange("B5").format.numberFormat="#,##0"; summary.getRange("C5:G5").format.numberFormat=currencyFormat;
summary.getRange("A8:C8").values=[["Channel","Operating spend","Share of acquisition"]]; header(summary.getRange("A8:C8"));
channelResults.forEach((x,i)=>{
  const r=9+i; summary.getRange(`A${r}`).values=[[x.name]]; summary.getRange(`B${r}`).formulas=[[`='Channel_Model'!$Q$${channelStart+i}`]]; summary.getRange(`C${r}`).formulas=[[`=IF('Channel_Model'!$Q$${channelTotal}>0,B${r}/'Channel_Model'!$Q$${channelTotal},0)`]];
});
const summaryChannelEnd=8+channelResults.length;
body(summary.getRange(`A9:C${summaryChannelEnd}`)); summary.getRange(`B9:B${summaryChannelEnd}`).format.numberFormat=currencyFormat; summary.getRange(`C9:C${summaryChannelEnd}`).format.numberFormat="0.0%";
const chart=summary.charts.add("bar",summary.getRange(`A8:B${summaryChannelEnd}`)); chart.title="Operating acquisition spend by channel"; chart.hasLegend=false; chart.yAxis={numberFormatCode:currencyFormat}; chart.setPosition("E8","J24");
const riskRow=Math.max(27,summaryChannelEnd+3); summary.getRange(`A${riskRow}:D${riskRow}`).values=[["Top risks","Severity","Owner","Response"]]; header(summary.getRange(`A${riskRow}:D${riskRow}`));
const topRisks=(intake.risks||[]).slice(0,3);
if (topRisks.length) summary.getRangeByIndexes(riskRow,0,topRisks.length,4).values=topRisks.map(x=>[x.risk,x.severity,x.owner,x.response]);
else summary.getRange(`A${riskRow+1}:D${riskRow+1}`).values=[["No risk supplied","medium","Project owner","Complete risk review before G1"]];
const riskRange=summary.getRange(`A${riskRow+1}:D${riskRow+Math.max(1,topRisks.length)}`); body(riskRange); riskRange.format.wrapText=true; riskRange.format.rowHeight=34;
summary.getRange("A:A").format.columnWidth=46; summary.getRange("B:H").format.columnWidth=18; summary.getRange("D:D").format.columnWidth=40; summary.getRange("I:J").format.columnWidth=14;
summary.freezePanes.freezeRows(4);

const reportTitle=esc(intake.project.brand?.report_name || `${intake.project.name} Marketing Budget Decision`);
const primary=hex(intake.project.brand?.primary_color,"#C92424"), secondary=hex(intake.project.brand?.accent_color,"#FFD34F");
const currency=intake.project.currency;
const money=n=>new Intl.NumberFormat("en-US",{style:"currency",currency,maximumFractionDigits:0}).format(n);
const num=n=>new Intl.NumberFormat("en-US",{maximumFractionDigits:1}).format(n);
const pct=n=>new Intl.NumberFormat("en-US",{style:"percent",maximumFractionDigits:1}).format(n);
const scenarioCards=scenarios.map(x=>`<article class="card ${x.id==="B"?"recommended":""}"><span class="sid">${x.id}</span><h3>${esc(x.name)}</h3><strong>${esc(money(x.total))}</strong><p>${esc(x.role)}</p></article>`).join("");
const channelBars=[...channelResults].sort((a,b)=>b.operating_spend-a.operating_spend).slice(0,7).map(x=>`<div class="bar"><div><span>${esc(x.name)}</span><b>${esc(money(x.operating_spend))}</b></div><i style="--w:${operatingAcquisition?x.operating_spend/operatingAcquisition*100:0}%"></i></div>`).join("");
const risksHtml=(intake.risks||[]).slice(0,3).map((x,i)=>`<article class="risk"><b>${i+1}</b><div><h3>${esc(x.risk)}</h3><p>${esc(x.response)} · Owner: ${esc(x.owner)}</p></div></article>`).join("") || `<article class="risk"><b>1</b><div><h3>Risk review not supplied</h3><p>Complete before G1.</p></div></article>`;
const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${reportTitle}</title><style>
:root{--p:${primary};--a:${secondary};--ink:#282423;--paper:#F9F8F3;--card:#fff}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font-family:Inter,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}.wrap{width:min(1120px,calc(100% - 32px));margin:auto}.top{position:sticky;top:0;z-index:3;background:rgba(249,248,243,.96);border-bottom:2px solid var(--ink)}.top .wrap{height:62px;display:flex;align-items:center;justify-content:space-between;font-weight:900}.status{padding:7px 10px;border:2px solid var(--ink);border-radius:99px;background:var(--a);font-size:11px}main{padding:38px 0 70px}.hero{display:grid;grid-template-columns:1.4fr .6fr;gap:18px}.panel,.card,.risk{border:2px solid var(--ink);border-radius:22px;box-shadow:5px 5px 0 var(--ink)}.ask{padding:38px;background:var(--p);color:white}.ask h1{margin:0;font-size:clamp(38px,6vw,68px);line-height:.96;letter-spacing:-.045em}.ask p{max-width:720px;font-weight:700}.ask strong{display:block;margin-top:28px;font-size:42px}.decision{padding:28px;background:var(--a)}.decision h2{margin:0 0 22px}.decision p{padding:12px 0;border-top:1px solid var(--ink);font-weight:750}section{padding-top:58px}.head{display:flex;justify-content:space-between;align-items:end;gap:24px;margin-bottom:18px}.head h2{margin:0;font-size:40px}.head p{max-width:560px;margin:0;color:#6C655F;font-weight:650}.kpis,.scenarios{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}.card{padding:24px;background:white}.card span{font-size:12px;font-weight:850}.card strong{display:block;margin:18px 0 8px;font-size:32px}.card.recommended{background:var(--a)}.sid{float:right;font-size:34px!important;opacity:.2}.split{display:grid;grid-template-columns:1fr 1fr;gap:18px}.bars,.risks{padding:24px;background:white}.bar{margin-bottom:15px}.bar div{display:flex;justify-content:space-between;gap:12px;font-size:13px}.bar i{display:block;height:13px;margin-top:6px;border:1.5px solid var(--ink);border-radius:99px;background:var(--p);width:var(--w)}.risk{display:grid;grid-template-columns:38px 1fr;gap:12px;padding:16px;margin-bottom:10px;background:white}.risk>b{display:grid;place-items:center;width:36px;height:36px;border:2px solid var(--ink);border-radius:50%;background:var(--a)}.risk h3,.risk p{margin:0}.risk p{margin-top:5px;color:#6C655F;font-size:13px}.foot{margin-top:36px;padding:18px;border:2px solid var(--ink);border-radius:16px;background:#5755BC;color:white;font-weight:750}footer{padding:26px 0;border-top:2px solid var(--ink);font-size:12px;color:#6C655F}@media(max-width:800px){.hero,.split{grid-template-columns:1fr}.kpis,.scenarios{grid-template-columns:1fr}.head{align-items:start;flex-direction:column}.ask,.decision{padding:24px}.wrap{width:min(100% - 28px,1120px)}}
</style></head><body><header class="top"><div class="wrap"><span>${esc(intake.project.name)}</span><span class="status">${intake.approvals.gate_G2?"APPROVED INTERNAL":"SAMPLE · NOT APPROVED"}</span></div></header><main class="wrap"><div class="hero"><article class="panel ask"><p>${esc(intake.project.archetype)} · ${esc(intake.project.period.start)} — ${esc(intake.project.period.end)}</p><h1>批准基础预算，备用额度单独授权。</h1><strong>${esc(money(basePlan))}</strong></article><aside class="panel decision"><h2>本次决定</h2><p>基础经营计划：${esc(money(basePlan))}</p><p>Formula floor：${esc(money(formulaFloor))}</p><p>独立 contingency：${esc(money(contingencyAmount))}</p></aside></div><section><div class="head"><h2>规模与效率</h2><p>目标价值仅在 value_per_outcome 有依据时显示；它不自动代表净收入、利润或投资回报。</p></div><div class="kpis"><article class="card"><span>${esc(intake.objective.primary_metric)}</span><strong>${esc(num(intake.objective.target_value))}</strong><p>${esc(intake.objective.unit)}</p></article><article class="card"><span>Cost / outcome</span><strong>${esc(money(basePlan/intake.objective.target_value))}</strong><p>基础计划口径</p></article><article class="card"><span>Budget / target value</span><strong>${targetMonetary?esc(pct(basePlan/targetMonetary)):"N/A"}</strong><p>${targetMonetary?"名义目标价值口径":"尚未提供 value_per_outcome"}</p></article></div></section><section><div class="head"><h2>三个透明场景</h2><p>A 为公式下限，B 为经营计划，C 只在 contingency 单独授权后可用。</p></div><div class="scenarios">${scenarioCards}</div></section><section><div class="head"><h2>资金用途与前三风险</h2><p>详细公式、来源和全部风险保留在工作簿与 JSON。</p></div><div class="split"><div class="panel bars">${channelBars}</div><div class="risks">${risksHtml}</div></div></section><div class="foot">Agent 只生成预算选项与决策材料，不批准预算、不启动投放。对外分发还需要 G3 disclosure。</div></main><footer><div class="wrap">${reportTitle} · ${esc(intake.project.id)} · ${intake.approvals.gate_G2?"approved internal":"sample"}</div></footer></body></html>`;

await fs.writeFile(path.join(outputDir,"project-budget-output.json"),JSON.stringify(output,null,2),"utf8");
await fs.writeFile(path.join(outputDir,"executive-report.html"),html,"utf8");

const inspect=await workbook.inspect({kind:"workbook,sheet,table,formula,thread",maxChars:200000,tableMaxRows:8,tableMaxCols:10,options:{maxResults:400}});
await fs.writeFile(path.join(outputDir,"workbook-inspect.ndjson"),inspect.ndjson,"utf8");
const errors=await workbook.inspect({kind:"match",searchTerm:"#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A",options:{useRegex:true,maxResults:300},summary:"formula error scan"});
await fs.writeFile(path.join(outputDir,"formula-errors.ndjson"),errors.ndjson,"utf8");

for (const sheet of ["Summary","Assumptions","Funnel","Channel_Model","Fixed_Costs","Staffing","Scenarios","Checks","Sources"]) {
  const image=await workbook.render({sheetName:sheet,autoCrop:"all",scale:1,format:"png"});
  await fs.writeFile(path.join(previewDir,`${sheet}.png`),new Uint8Array(await image.arrayBuffer()));
}
const xlsx=await SpreadsheetFile.exportXlsx(workbook);
await xlsx.save(path.join(outputDir,"marketing-budget-model.xlsx"));
console.log(JSON.stringify({project_id:intake.project.id,output_dir:outputDir,base_plan:round(basePlan),formula_floor:round(formulaFloor),contingency:round(contingencyAmount),scenario_ceiling:round(ceiling),formula_error_scan:errors.ndjson},null,2));
process.exitCode = 0;
