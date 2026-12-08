import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { getKpTemplateIdentity, type SavedProposalRenderInput } from '@pero/kp-template';
import { RendererHttpError, renderProposalPdf, renderProposalBundle, renderContractDocx, rasterizeRetainedPdf } from '../src/server/kp/renderer-client';

const identity = getKpTemplateIdentity();
const input: SavedProposalRenderInput = { kind: 'pdf', proposalId: 'proposal', revision: 4, state: { items: [] }, assets: [], templateHash: identity.templateHash };
const secret = 'SYNTHETIC_INTERNAL_RENDERER_SECRET_184';
test('клиент договора принимает промежуточный прогресс через настоящий HTTP', async () => {
  const server = createServer((request, response) => {
    assert.equal(request.headers['x-pero-renderer-progress'], 'contract');
    request.resume();
    request.on('end', () => {
      response.writeProcessing();
      response.writeHead(504);
      response.end();
    });
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    let progress = 0;
    await assert.rejects(renderProposalBundle(input, { secret, baseUrl: `http://127.0.0.1:${address.port}`,
      onProgress: () => { progress++; } }), /KP_RENDER_STALLED/);
    assert.equal(progress, 1);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => { server.close(() => resolve()); }); }
});
test('попытка DOCX передаёт корреляцию и различает HTTP-отказ и некорректный результат', async () => {
  const jobId = '550e8400-e29b-41d4-a716-446655440000';
  const docx = { kind: 'docx' as const, settings: {}, summary: {}, profile: {}, rendered: [], templateHash: identity.templateHash };
  const phases: string[] = [];
  const attempt = { secret, trace: { jobId, attempt: 3 }, onPhase: (phase: string) => phases.push(phase) };
  await assert.rejects(renderContractDocx(docx, { ...attempt, fetcher: async (_url, options) => {
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('x-pero-render-job'), jobId);
    assert.equal(headers.get('x-pero-render-attempt'), '3');
    return new Response('private response body', { status: 502 });
  } }), error => error instanceof RendererHttpError && error.httpStatus === 502 && !error.message.includes('private'));
  assert.deepEqual(phases.splice(0), ['RPC_REQUEST', 'RPC_STATUS']);
  await assert.rejects(renderContractDocx(docx, { ...attempt, fetcher: async () => new Response('{}') }), /KP_RENDERER_RESPONSE_INVALID/);
  assert.deepEqual(phases, ['RPC_REQUEST', 'RPC_STATUS', 'RPC_READ', 'RPC_VALIDATE']);
});

test('web client calls only internal fixed endpoint and checks PDF identity before publication', async () => {
  let calls = 0;
  const result = await renderProposalPdf(input, { baseUrl: 'http://renderer.invalid:3100', secret, fetcher: async (url, options) => {
    calls++; assert.equal(String(url), 'http://renderer.invalid:3100/v1/render');
    assert.equal((options?.headers as Record<string, string>)['x-pero-renderer-key'], secret);
    assert.deepEqual(JSON.parse(options?.body as string), input); assert.equal(options?.redirect, 'error');
    return new Response(JSON.stringify({ kind: 'pdf', bytesBase64: Buffer.from('%PDF-1.7\nfixture').toString('base64'), pageCount: 65, templateHash: identity.templateHash }));
  } });
  assert.equal(calls, 1); assert.equal(result.bytes.subarray(0, 5).toString(), '%PDF-'); assert.equal(result.pageCount, 65);
});
test('invalid configuration, secret, result version, PDF bytes or mismatched raster pages fail closed', async () => {
  const unexpected: typeof fetch = async () => { throw Error('UNEXPECTED_NETWORK'); };
  await assert.rejects(renderProposalPdf(input, { baseUrl: 'file:///private', secret, fetcher: unexpected }), /CONFIGURATION/);
  await assert.rejects(renderProposalPdf(input, { baseUrl: 'http://renderer.invalid', secret: '', fetcher: unexpected }), /SECRET/);
  for (const patch of [{ templateHash: 'other' }, { bytesBase64: 'invalid' }, { pageCount: 0 }, { pageCount: 1.5 }]) {
    const fetcher: typeof fetch = async () => new Response(JSON.stringify({ kind: 'pdf', pageCount: 1, templateHash: identity.templateHash,
      bytesBase64: Buffer.from('%PDF-1.7\n').toString('base64'), ...patch }));
    await assert.rejects(renderProposalPdf(input, { secret, fetcher }), /RESPONSE/);
  }
  await assert.rejects(rasterizeRetainedPdf(Buffer.from('%PDF-1.7\n'), { secret,
    fetcher: async () => new Response(JSON.stringify({ kind: 'rasterize', pageCount: 2, pagesBase64: ['aGVsbG8='], templateHash: identity.templateHash })) }), /RESPONSE/);
});

test('fresh proposal bundle and bounded DOCX expose verified bytes through the internal client', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const bundle = await renderProposalBundle(input, { secret, fetcher: async (_url, options) => {
    assert.equal(JSON.parse(options?.body as string).kind, 'bundle');
    return new Response(JSON.stringify({ kind: 'bundle', bytesBase64: Buffer.from('%PDF-1.7\n').toString('base64'), pagesBase64: Array(65).fill(png.toString('base64')), pageCount: 65, templateHash: identity.templateHash }));
  } });
  assert.equal(bundle.pages.length, 65); assert.deepEqual(bundle.pages[0], png);
  const contract = await renderContractDocx({ kind: 'docx', settings: {}, summary: {}, profile: {}, rendered: [], templateHash: identity.templateHash }, { secret,
    fetcher: async (_url, options) => {
      assert.equal((options?.headers as Record<string, string>)['x-pero-renderer-kind'], 'docx');
      return new Response(JSON.stringify({ kind: 'docx', bytesBase64: Buffer.from('PK-fixture').toString('base64'), pageCount: 65, templateHash: identity.templateHash }));
    } });
  assert.equal(contract.bytes.toString(), 'PK-fixture');
  const raster = await rasterizeRetainedPdf(Buffer.from('%PDF-1.7\n'), { secret,
    fetcher: async () => new Response(JSON.stringify({ kind: 'rasterize', pagesBase64: Array(65).fill(png.toString('base64')), pageCount: 65, templateHash: identity.templateHash })) });
  assert.equal(raster.pages.length, 65);
});
