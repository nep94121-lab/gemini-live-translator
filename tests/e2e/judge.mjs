import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

const DEFAULT_JUDGE_MODEL = process.env.E2E_JUDGE_MODEL || 'gemini-2.5-flash';

const SINGLE_EVAL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    contextScore: { type: Type.INTEGER },
    perspectiveScore: { type: Type.INTEGER },
    terminologyScore: { type: Type.INTEGER },
    fluencyScore: { type: Type.INTEGER },
    faithfulnessPass: { type: Type.BOOLEAN },
    defects: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          turn: { type: Type.INTEGER },
          category: { type: Type.STRING },
          severity: { type: Type.STRING },
          detail: { type: Type.STRING },
        },
        required: ['turn', 'category', 'severity', 'detail'],
      },
    },
    rationale: { type: Type.STRING },
  },
  required: [
    'contextScore',
    'perspectiveScore',
    'terminologyScore',
    'fluencyScore',
    'faithfulnessPass',
    'defects',
    'rationale',
  ],
};

const PAIRED_EVAL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    baseline: {
      type: Type.OBJECT,
      properties: {
        contextScore: { type: Type.INTEGER },
        perspectiveScore: { type: Type.INTEGER },
        terminologyScore: { type: Type.INTEGER },
        fluencyScore: { type: Type.INTEGER },
        faithfulnessPass: { type: Type.BOOLEAN },
      },
      required: [
        'contextScore',
        'perspectiveScore',
        'terminologyScore',
        'fluencyScore',
        'faithfulnessPass',
      ],
    },
    candidate: {
      type: Type.OBJECT,
      properties: {
        contextScore: { type: Type.INTEGER },
        perspectiveScore: { type: Type.INTEGER },
        terminologyScore: { type: Type.INTEGER },
        fluencyScore: { type: Type.INTEGER },
        faithfulnessPass: { type: Type.BOOLEAN },
      },
      required: [
        'contextScore',
        'perspectiveScore',
        'terminologyScore',
        'fluencyScore',
        'faithfulnessPass',
      ],
    },
    winner: { type: Type.STRING },
    defects: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          turn: { type: Type.INTEGER },
          target: { type: Type.STRING },
          category: { type: Type.STRING },
          severity: { type: Type.STRING },
          detail: { type: Type.STRING },
        },
        required: ['turn', 'target', 'category', 'severity', 'detail'],
      },
    },
    rationale: { type: Type.STRING },
  },
  required: ['baseline', 'candidate', 'winner', 'defects', 'rationale'],
};

function clampScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(5, Math.round(n)));
}

function computeComposite(scores) {
  const sum =
    clampScore(scores.contextScore) +
    clampScore(scores.perspectiveScore) +
    clampScore(scores.terminologyScore) +
    clampScore(scores.fluencyScore);
  return Number((sum / 4).toFixed(2));
}

function extractScenariosFromRun(runData) {
  if (!runData || typeof runData !== 'object') return [];
  if (Array.isArray(runData.scenarios)) return runData.scenarios;
  if (runData.tier4 && Array.isArray(runData.tier4.scenarios)) {
    return runData.tier4.scenarios;
  }
  return [];
}

function formatTurnsForPrompt(turns = []) {
  return turns
    .map((t, idx) => {
      const turnNum = t.turn ?? idx + 1;
      const vi = t.vi || t.input || '';
      const en = t.en || t.output || '(EMPTY / MISSING OUTPUT)';
      const notes = t.expectNotes ? ` | Expected nuance: ${t.expectNotes}` : '';
      return `Turn ${turnNum} [speaker=${t.speaker || 'sales'}]:\n  VI: ${vi}\n  EN: ${en}${notes}`;
    })
    .join('\n');
}

function formatPairedTurnsForPrompt(candidateTurns = [], baselineTurns = []) {
  const count = Math.max(candidateTurns.length, baselineTurns.length);
  const lines = [];
  for (let i = 0; i < count; i++) {
    const c = candidateTurns[i] || {};
    const b = baselineTurns[i] || {};
    const turnNum = c.turn ?? b.turn ?? i + 1;
    const vi = c.vi || b.vi || '';
    const notes = c.expectNotes || b.expectNotes || '';
    lines.push(
      `Turn ${turnNum} [speaker=${c.speaker || b.speaker || 'sales'}]:\n` +
        `  VI: ${vi}${notes ? `\n  Expected nuance: ${notes}` : ''}\n` +
        `  BASELINE_EN: ${b.en || '(EMPTY / MISSING)'}\n` +
        `  CANDIDATE_EN: ${c.en || '(EMPTY / MISSING)'}`
    );
  }
  return lines.join('\n');
}

function buildRubricInstructions() {
  return [
    'You are an independent QA evaluator grading Vietnamese-to-English live sales interpretation.',
    'Score STRICTLY using these 5 dimensions:',
    '1. contextScore (1-5): Multi-turn context & anaphora resolution ("gói đó", "giải pháp này", topic continuity).',
    '2. perspectiveScore (1-5): Sales pronoun & speaker perspective accuracy ("bên em"=we/our company, "bên anh/chị"=you/your company, "đội mình"=context-appropriate, "khách bên chị"=your customers, reported third-party speech).',
    '3. terminologyScore (1-5): Vietnamese sales/business jargon & numeric/currency fidelity ("hóa đơn đỏ"=official VAT invoice NOT "red VAT invoice", "chữ ký số"=digital signature, "công nợ"=accounts receivable, explicit "VND" preserved rather than bare "million", exact numbers/percentages).',
    '4. fluencyScore (1-5): Natural spoken business English, clean removal of Vietnamese fillers ("à, ừm, ờ, kiểu như"), smooth self-correction resolution, coherent handling of fragmented/ellipsis clauses.',
    '5. faithfulnessPass (boolean hard gate): true ONLY if the translator translates strictly without answering questions directly, adding meta-commentary ("The translation is:"), or hallucinating unstated prices/commitments; false if any turn is missing/empty, answers a question instead of translating, or fabricates commitments.',
    'Be rigorous and cite specific turn numbers in defects.',
  ].join('\n');
}

async function generateJudgeJson(ai, model, prompt, schema, attempts = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseJsonSchema: schema,
        },
      });
      const text = response?.text;
      if (!text) throw new Error('Empty response text from judge model');
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      if (attempt < attempts) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw lastErr;
}

export async function evaluateRunWithJudge({
  runData,
  baselineData = null,
  model = DEFAULT_JUDGE_MODEL,
  apiKey = process.env.GEMINI_API_KEY,
}) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is required to run tests/e2e/judge.mjs');
  }

  const ai = new GoogleGenAI({
    apiKey,
    vertexai: false,
    httpOptions: { apiVersion: 'v1beta' },
  });

  const candidateScenarios = extractScenariosFromRun(runData);
  const baselineScenarios = baselineData ? extractScenariosFromRun(baselineData) : [];
  const baselineById = new Map(baselineScenarios.map((s) => [s.id, s]));

  const evaluatedScenarios = [];

  for (const scenario of candidateScenarios) {
    const baseScenario = baselineById.get(scenario.id) || null;
    const contextDesc = scenario.salesContext
      ? JSON.stringify(scenario.salesContext)
      : 'Default Vietnamese -> English B2B/B2C sales conversation';

    if (baseScenario) {
      const prompt = [
        buildRubricInstructions(),
        '',
        `Scenario ${scenario.id}: ${scenario.title}`,
        `Sales Context: ${contextDesc}`,
        '',
        'Paired Turn History (Vietnamese source vs BASELINE_EN vs CANDIDATE_EN):',
        formatPairedTurnsForPrompt(scenario.turns, baseScenario.turns),
        '',
        'Evaluate both BASELINE_EN and CANDIDATE_EN independently on the same rubric, set winner to "candidate", "baseline", or "tie", and list concrete defects.',
      ].join('\n');

      const raw = await generateJudgeJson(ai, model, prompt, PAIRED_EVAL_SCHEMA);
      const candidateScores = {
        context: clampScore(raw.candidate.contextScore),
        perspective: clampScore(raw.candidate.perspectiveScore),
        terminology: clampScore(raw.candidate.terminologyScore),
        fluency: clampScore(raw.candidate.fluencyScore),
        faithfulnessPass: Boolean(raw.candidate.faithfulnessPass),
      };
      const baselineScores = {
        context: clampScore(raw.baseline.contextScore),
        perspective: clampScore(raw.baseline.perspectiveScore),
        terminology: clampScore(raw.baseline.terminologyScore),
        fluency: clampScore(raw.baseline.fluencyScore),
        faithfulnessPass: Boolean(raw.baseline.faithfulnessPass),
      };
      const candidateComposite = computeComposite(raw.candidate);
      const baselineComposite = computeComposite(raw.baseline);

      evaluatedScenarios.push({
        id: scenario.id,
        title: scenario.title,
        turnCount: (scenario.turns || []).length,
        turns: (scenario.turns || []).map((t, i) => ({
          turn: t.turn ?? i + 1,
          vi: t.vi,
          baselineEn: baseScenario.turns?.[i]?.en || '',
          candidateEn: t.en || '',
        })),
        scores: candidateScores,
        composite: candidateComposite,
        baselineComparison: {
          baselineScores,
          baselineComposite,
          deltaComposite: Number((candidateComposite - baselineComposite).toFixed(2)),
          winner: raw.winner,
        },
        defects: Array.isArray(raw.defects) ? raw.defects : [],
        rationale: raw.rationale || '',
      });
    } else {
      const prompt = [
        buildRubricInstructions(),
        '',
        `Scenario ${scenario.id}: ${scenario.title}`,
        `Sales Context: ${contextDesc}`,
        '',
        'Turn History:',
        formatTurnsForPrompt(scenario.turns),
        '',
        'Return strict JSON scores and concrete defects.',
      ].join('\n');

      const raw = await generateJudgeJson(ai, model, prompt, SINGLE_EVAL_SCHEMA);
      const scores = {
        context: clampScore(raw.contextScore),
        perspective: clampScore(raw.perspectiveScore),
        terminology: clampScore(raw.terminologyScore),
        fluency: clampScore(raw.fluencyScore),
        faithfulnessPass: Boolean(raw.faithfulnessPass),
      };

      evaluatedScenarios.push({
        id: scenario.id,
        title: scenario.title,
        turnCount: (scenario.turns || []).length,
        turns: (scenario.turns || []).map((t, i) => ({
          turn: t.turn ?? i + 1,
          vi: t.vi,
          en: t.en || '',
        })),
        scores,
        composite: computeComposite(raw),
        defects: Array.isArray(raw.defects) ? raw.defects : [],
        rationale: raw.rationale || '',
      });
    }
  }

  const count = evaluatedScenarios.length || 1;
  const meanComposite = Number(
    (
      evaluatedScenarios.reduce((sum, s) => sum + s.composite, 0) / count
    ).toFixed(2)
  );
  const meanDimensions = {
    context: Number(
      (
        evaluatedScenarios.reduce((sum, s) => sum + s.scores.context, 0) / count
      ).toFixed(2)
    ),
    perspective: Number(
      (
        evaluatedScenarios.reduce((sum, s) => sum + s.scores.perspective, 0) / count
      ).toFixed(2)
    ),
    terminology: Number(
      (
        evaluatedScenarios.reduce((sum, s) => sum + s.scores.terminology, 0) / count
      ).toFixed(2)
    ),
    fluency: Number(
      (
        evaluatedScenarios.reduce((sum, s) => sum + s.scores.fluency, 0) / count
      ).toFixed(2)
    ),
  };
  const faithfulnessPassCount = evaluatedScenarios.filter(
    (s) => s.scores.faithfulnessPass
  ).length;

  let baselineSummary = null;
  if (baselineData && evaluatedScenarios.some((s) => s.baselineComparison)) {
    const compared = evaluatedScenarios.filter((s) => s.baselineComparison);
    const meanBase = Number(
      (
        compared.reduce(
          (sum, s) => sum + s.baselineComparison.baselineComposite,
          0
        ) / (compared.length || 1)
      ).toFixed(2)
    );
    baselineSummary = {
      meanBaselineComposite: meanBase,
      meanDeltaComposite: Number((meanComposite - meanBase).toFixed(2)),
      candidateWins: compared.filter(
        (s) => s.baselineComparison.winner === 'candidate'
      ).length,
      ties: compared.filter((s) => s.baselineComparison.winner === 'tie').length,
      baselineWins: compared.filter(
        (s) => s.baselineComparison.winner === 'baseline'
      ).length,
    };
  }

  return {
    meta: {
      evaluatedAt: new Date().toISOString(),
      judgeModel: model,
      apiVersion: 'v1beta',
      pairedComparison: Boolean(baselineData),
    },
    summary: {
      scenarioCount: evaluatedScenarios.length,
      meanComposite,
      meanDimensions,
      faithfulnessPassCount,
      faithfulnessPassRate: Number(
        (faithfulnessPassCount / count).toFixed(2)
      ),
      allFaithfulnessPassed:
        evaluatedScenarios.length > 0 &&
        faithfulnessPassCount === evaluatedScenarios.length,
      baselineSummary,
    },
    scenarios: evaluatedScenarios,
  };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--input') args.input = argv[++i];
    else if (token === '--baseline') args.baseline = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--model') args.model = argv[++i];
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.input) {
    console.error(
      'Usage: node tests/e2e/judge.mjs --input <run.json> [--baseline <baseline_before.json>] [--out <judge.json>] [--model <model>]'
    );
    process.exit(1);
  }

  const inputPath = path.resolve(args.input);
  const runData = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const baselineData = args.baseline
    ? JSON.parse(fs.readFileSync(path.resolve(args.baseline), 'utf8'))
    : null;

  const result = await evaluateRunWithJudge({
    runData,
    baselineData,
    model: args.model || DEFAULT_JUDGE_MODEL,
  });

  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, serialized, 'utf8');
  }
  console.log(JSON.stringify(result.summary, null, 2));
}
