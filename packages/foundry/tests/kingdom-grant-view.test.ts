import { expect, test } from 'bun:test';
import { chorusResourceKind, oracleResourceKind } from '@inixiative/integrations/contracts';
import { kingdomGrantView } from '../src/providers/kingdom-grant-view';

const kingdomProjectId = '01a22cfb-3376-7e71-9d06-46226f55040f';
const integrationId = '01a26a8c-52d0-7bf8-81cb-26731021a8aa';
const projects = {
  linked: {
    id: 'linked',
    path: '/repo/kingdom',
    label: 'kingdom',
    kingdomProject: { kingdom: 'k', projectId: kingdomProjectId },
  },
  unlinked: { id: 'unlinked', path: '/repo/other' },
};

test('a hosted Chorus grant names the local project linked to its Kingdom project', () => {
  expect(
    kingdomGrantView(
      {
        id: '01a2961f-1251-7849-acee-d65c12f01b87',
        resourceModel: 'IntegrationResource',
        integrationResourceId: '01a26fed-1d96-7a18-a189-f460ef67f879',
        full: false,
        operations: ['chorus.advise', 'chorus.guard'],
        kind: chorusResourceKind,
        externalId: kingdomProjectId,
        integrationId,
        provider: 'chorus',
      },
      projects,
    ),
  ).toMatchObject({
    provider: 'chorus',
    everyResource: false,
    full: false,
    operations: ['chorus.advise', 'chorus.guard'],
    kingdomProjectId,
    localProjects: ['kingdom'],
  });
});

test('a provider id that is no Kingdom project matches no local project', () => {
  const view = kingdomGrantView(
    {
      id: '01a2961f-1251-7849-acee-d65c12f01b88',
      resourceModel: 'IntegrationResource',
      integrationResourceId: '01a26fed-1d96-7a18-a189-f460ef67f870',
      full: true,
      kind: 'repository',
      externalId: kingdomProjectId,
      integrationId,
      provider: 'githubOrganization',
    },
    projects,
  );
  expect(view.kingdomProjectId).toBeUndefined();
  expect(view.localProjects).toEqual([]);
});

test('a scope grant covers every resource of its kind, in one project when it names one', () => {
  expect(
    kingdomGrantView(
      {
        id: '01a2961f-1251-7849-acee-d65c12f01b89',
        resourceModel: 'Integration',
        integrationId,
        kind: 'subscription',
        projectId: kingdomProjectId,
        full: true,
      },
      projects,
    ),
  ).toMatchObject({ everyResource: true, full: true, localProjects: ['kingdom'] });
});

test('an Oracle grant names the local project linked to its Kingdom project', () => {
  expect(
    kingdomGrantView(
      {
        id: '01a2961f-1251-7849-acee-d65c12f01b90',
        resourceModel: 'IntegrationResource',
        integrationResourceId: '01a26fed-1d96-7a18-a189-f460ef67f880',
        full: false,
        operations: ['appraisal.read', 'progress.read'],
        kind: oracleResourceKind,
        externalId: kingdomProjectId,
        integrationId,
        provider: 'oracle',
      },
      projects,
    ),
  ).toMatchObject({
    provider: 'oracle',
    kind: oracleResourceKind,
    everyResource: false,
    full: false,
    operations: ['appraisal.read', 'progress.read'],
    kingdomProjectId,
    localProjects: ['kingdom'],
  });
});
