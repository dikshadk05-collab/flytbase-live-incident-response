import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { renderAgentMarkdown, runEdgeCaseAgent, type FailureInput } from './llm-agent';

interface Row {
  id: string;
  title: string;
  level: string;
  file: string;
  status: string;
  durationMs: number;
  error: string;
  screenshots: string[];
  skipReason: string;
  detections: Array<Record<string, unknown>>;
}

const HERE = __dirname;

function levelOf(file: string): string {
  const name = path.basename(file);
  if (name.startsWith('level1')) return 'L1';
  if (name.startsWith('level2')) return 'L2';
  if (name.startsWith('level3')) return 'L3';
  if (name.startsWith('bug-detection')) return 'Bug proof';
  return '-';
}

function stdoutText(result: TestResult): string {
  return (result.stdout ?? []).map((chunk) => (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))).join('');
}

function detectionsFrom(result: TestResult): Array<Record<string, unknown>> {
  return stdoutText(result)
    .split('\n')
    .filter((line) => line.startsWith('[detection] '))
    .flatMap((line) => {
      try {
        return [JSON.parse(line.slice('[detection] '.length)) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** Writes tests/e2e/report.json and tests/e2e/REPORT.md, including the LLM/offline edge-case section. */
class E2eReporter implements Reporter {
  private rows = new Map<string, Row>();
  private startedAt = Date.now();

  onBegin() {
    this.startedAt = Date.now();
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const file = path.relative(HERE, test.location.file);
    const skipAnnotation = test.annotations.find((annotation) => annotation.type === 'skip');
    const skipReason = result.status === 'skipped' ? (skipAnnotation?.description ?? '') : '';
    this.rows.set(test.id, {
      id: test.id,
      title: test.titlePath().slice(1).join(' › '),
      level: levelOf(file),
      file,
      status: result.status,
      durationMs: result.duration,
      error: result.error?.message ?? '',
      screenshots: result.attachments
        .filter((attachment) => attachment.name === 'screenshot' && attachment.path)
        .map((attachment) => path.relative(HERE, attachment.path as string)),
      skipReason,
      detections: detectionsFrom(result),
    });
  }

  async onEnd(result: FullResult) {
    const rows = [...this.rows.values()];
    const count = (status: string) => rows.filter((row) => row.status === status).length;
    const totals = { passed: count('passed'), failed: count('failed') + count('timedOut') + count('interrupted'), skipped: count('skipped'), total: rows.length };
    const failures: FailureInput[] = rows
      .filter((row) => row.status === 'failed' || row.status === 'timedOut' || row.status === 'interrupted')
      .map((row) => ({ title: row.title, error: row.error }));

    let agent;
    try {
      agent = await runEdgeCaseAgent({ failures });
    } catch (error) {
      agent = {
        provider: 'offline',
        model: null,
        planned: false,
        summary: [`Edge-case agent could not run: ${(error as Error).message}`],
        liveState: {},
        edgeCases: [],
      };
    }

    const detections = rows.flatMap((row) => row.detections.map((detection) => ({ test: row.title, ...detection })));
    const generatedAt = new Date().toISOString();
    const durationSeconds = ((Date.now() - this.startedAt) / 1000).toFixed(1);

    fs.writeFileSync(path.join(HERE, 'report.json'), `${JSON.stringify({
      generatedAt,
      overall: result.status,
      durationSeconds: Number(durationSeconds),
      totals,
      tests: rows,
      detections,
      agent,
    }, null, 2)}\n`);

    const md: string[] = [];
    md.push('# FlytBase cockpit: end-to-end test report');
    md.push('');
    md.push(`Generated ${generatedAt} in ${durationSeconds} s. Overall: **${result.status.toUpperCase()}**.`);
    md.push('');
    md.push(`Passed ${totals.passed} · Failed ${totals.failed} · Skipped ${totals.skipped} · Total ${totals.total}`);
    md.push('');
    md.push('## Summary');
    md.push('');
    md.push(agent.summary.map((line: string) => `- ${line}`).join('\n'));
    md.push('');
    md.push('## Test results');
    md.push('');
    md.push('| Level | Test | Status | Duration | Notes |');
    md.push('| --- | --- | --- | --- | --- |');
    for (const row of rows) {
      const note = row.status === 'skipped' ? row.skipReason : row.status === 'failed' || row.status === 'timedOut' ? row.error.split('\n')[0] : '';
      md.push(`| ${row.level} | ${cell(row.title)} | ${row.status.toUpperCase()} | ${(row.durationMs / 1000).toFixed(1)} s | ${cell(note)} |`);
    }
    md.push('');

    const failed = rows.filter((row) => row.status === 'failed' || row.status === 'timedOut');
    if (failed.length) {
      md.push('## Failures');
      md.push('');
      for (const row of failed) {
        md.push(`### ${row.title}`);
        md.push('');
        md.push('```');
        md.push(row.error.slice(0, 2000));
        md.push('```');
        for (const shot of row.screenshots) md.push(`- Screenshot: \`${shot}\``);
        md.push('');
      }
    }

    md.push('## Bug-detection matrix');
    md.push('');
    if (!detections.length) {
      md.push('No detector output was captured.');
    } else {
      md.push('| Bug | Mode | Verdict | Evidence |');
      md.push('| --- | --- | --- | --- |');
      for (const detection of detections) {
        const mode = detection.control ? 'control (all off)' : 'bug on';
        md.push(`| ${cell(String(detection.bug))} | ${mode} | ${String(detection.status).toUpperCase()} | ${cell(String(detection.evidence))} |`);
      }
    }
    md.push('');
    md.push(renderAgentMarkdown(agent));

    fs.writeFileSync(path.join(HERE, 'REPORT.md'), `${md.join('\n')}\n`);
    console.log(`\nReport written: ${path.join(HERE, 'REPORT.md')} and report.json`);
  }
}

export default E2eReporter;
