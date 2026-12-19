import type { HistoryPage } from './case-cad87cf0.fixture.js';

// The recorded state of the same Work after the review rounds that followed the `continue`, stopped again on its Question about
// PUBLICATION_NOT_PUBLISHABLE: the whole `factory history` in its four pages of 50, 50, 50 and 13 entries, with every field. Nothing is
// added, left out or renamed. The refusal of `factory show` is the one of the earlier record, which `showRefusal` holds.
export const currentHistoryPages: HistoryPage[] = [
  {
    kind: 'history',
    work_id: 'cad87cf0-c08d-4fcb-b9d0-5d31aec0ca3f',
    filter: {
      execution: null,
      role: null,
    },
    page: {
      cursor: 0,
      limit: 50,
      returned: 50,
      filtered: 163,
      total: 163,
      nextCursor: 50,
      fitted: false,
    },
    entries: [
      {
        sequence: 0,
        role: null,
        executionId: null,
        links: {},
        entry: {
          at: '2026-12-19T08:14:34.897Z',
          event: 'admitted',
          origin: 'github-polling',
          sequence: 248,
        },
      },
      {
        sequence: 1,
        role: null,
        executionId: null,
        links: {},
        entry: {
          at: '2026-12-19T08:14:34.897Z',
          event: 'environment-evaluated',
          origin: 'github-polling',
          detail: 'environment-pinned:652c4ab527faa2578ee42976f3eb1afda7be1b88:e5b18d44d53611b8aefcead268eedb47071e4ac6a5d82e7eea03a50bbe89269f',
        },
      },
      {
        sequence: 2,
        role: null,
        executionId: null,
        links: {
          evaluationId: '9dae9b9a-1e55-4be9-addb-d592b7af9dce',
        },
        entry: {
          at: '2026-12-19T08:14:53.868Z',
          event: 'dependencies-changed',
          origin: 'github-polling',
          before: null,
          after: 'satisfied',
          evaluationId: '9dae9b9a-1e55-4be9-addb-d592b7af9dce',
        },
      },
      {
        sequence: 3,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:15:16.457Z',
          event: 'execution-reserved',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
      },
      {
        sequence: 4,
        role: null,
        executionId: null,
        links: {},
        entry: {
          at: '2026-12-19T08:15:19.248Z',
          event: 'environment-evaluated',
          origin: 'controller-dispatch',
          detail:
            'environment-base:d4c9dfa001a7fe0b22384a33815be0101d1f5c97f3b299d8e4bb900f6fc8f756:e5b18d44d53611b8aefcead268eedb47071e4ac6a5d82e7eea03a50bbe89269f:90aad89b92979812318c9429961284bfe744bc862f82d8fe50ea9e4e009a53ab:reused',
        },
      },
      {
        sequence: 5,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:15:19.248Z',
          event: 'execution-prepared',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
      },
      {
        sequence: 6,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:15:46.988Z',
          event: 'execution-booted',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
      },
      {
        sequence: 7,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:15:49.458Z',
          event: 'activation-requested',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
      },
      {
        sequence: 8,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:15:49.820Z',
          event: 'execution-started',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
          detail: '21450c6c-3b5e-43ae-834b-e4f3db33fb14',
        },
      },
      {
        sequence: 9,
        role: null,
        executionId: null,
        links: {
          questionId: '098287d3-bc70-4fc1-bc93-22b8c4290f46',
        },
        entry: {
          at: '2026-12-19T08:28:08.993Z',
          event: 'question-recorded',
          origin: 'controller-dispatch',
          questionId: '098287d3-bc70-4fc1-bc93-22b8c4290f46',
          detail: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
      },
      {
        sequence: 10,
        role: null,
        executionId: null,
        links: {
          questionId: '098287d3-bc70-4fc1-bc93-22b8c4290f46',
        },
        entry: {
          at: '2026-12-19T08:28:12.623Z',
          event: 'question-published',
          origin: 'controller-publication',
          questionId: '098287d3-bc70-4fc1-bc93-22b8c4290f46',
          detail: 'https://github.com/Sanmoo/software-factory-durable/issues/1223#issuecomment-7863880557',
        },
      },
      {
        sequence: 11,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:28:14.124Z',
          event: 'preservation-refused',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
          detail: 'question:HEAD_NOT_PUBLISHED:HEAD 652c4ab527faa2578ee42976f3eb1afda7be1b88 is not published: the Work branch does not exist on origin',
        },
      },
      {
        sequence: 12,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:28:49.321Z',
          event: 'preservation-accepted',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
          detail: 'question:652c4ab527faa2578ee42976f3eb1afda7be1b88',
        },
      },
      {
        sequence: 13,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:28:49.340Z',
          event: 'execution-ended',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
          detail: 'question',
        },
      },
      {
        sequence: 14,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:28:56.665Z',
          event: 'boot-ended',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
          detail: 'boot-9466aa8d-8bf3-4533-adcf-13cb288ad248:start->end:absent..unknown',
        },
      },
      {
        sequence: 15,
        role: 'builder',
        executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        links: {
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
        entry: {
          at: '2026-12-19T08:28:56.672Z',
          event: 'slot-released',
          origin: 'controller-dispatch',
          executionId: '88e17ab1-a86d-4e1c-8995-e28f10afbed8',
        },
      },
      {
        sequence: 16,
        role: null,
        executionId: null,
        links: {},
        entry: {
          at: '2026-12-19T12:07:44.754Z',
          event: 'retention-evaluated',
          origin: 'controller-retention',
          detail: 'retained:undelivered:0 eligible:protected:QUESTION_OPEN:098287d3-bc70-4fc1-bc93-22b8c4290f46',
        },
      },
      {
        sequence: 17,
        role: null,
        executionId: null,
        links: {
          questionId: '098287d3-bc70-4fc1-bc93-22b8c4290f46',
        },
        entry: {
          at: '2026-12-19T16:01:06.586Z',
          event: 'question-answered',
          origin: 'github-comment',
          questionId: '098287d3-bc70-4fc1-bc93-22b8c4290f46',
          detail: 'github-comment:7870152631',
        },
      },
      {
        sequence: 18,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:01:09.829Z',
          event: 'execution-reserved',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
      },
      {
        sequence: 19,
        role: null,
        executionId: null,
        links: {},
        entry: {
          at: '2026-12-19T16:01:10.722Z',
          event: 'environment-evaluated',
          origin: 'controller-dispatch',
          detail:
            'environment-base:d4c9dfa001a7fe0b22384a33815be0101d1f5c97f3b299d8e4bb900f6fc8f756:e5b18d44d53611b8aefcead268eedb47071e4ac6a5d82e7eea03a50bbe89269f:90aad89b92979812318c9429961284bfe744bc862f82d8fe50ea9e4e009a53ab:reused',
        },
      },
      {
        sequence: 20,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:01:10.722Z',
          event: 'execution-prepared',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
      },
      {
        sequence: 21,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:02:17.907Z',
          event: 'execution-booted',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
      },
      {
        sequence: 22,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:02:20.738Z',
          event: 'activation-requested',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
      },
      {
        sequence: 23,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:02:21.239Z',
          event: 'execution-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: '9004961d-56c0-4dff-bc72-d69a1d6a3160',
        },
      },
      {
        sequence: 24,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:45:08.686Z',
          event: 'review-handoff',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:captured',
        },
      },
      {
        sequence: 25,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:45:09.050Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:standards',
        },
      },
      {
        sequence: 26,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:45:09.085Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:spec',
        },
      },
      {
        sequence: 27,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:45:50.109Z',
          event: 'reviewer-resubmission-requested',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:spec:a1:1/2',
        },
      },
      {
        sequence: 28,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:45:50.109Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:spec:incomplete',
        },
      },
      {
        sequence: 29,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:45:56.261Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 30,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:46:04.806Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:standards:incomplete',
        },
      },
      {
        sequence: 31,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:46:05.438Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:spec:a2',
        },
      },
      {
        sequence: 32,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:46:07.645Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:standards:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 33,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:46:15.540Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:standards:a2',
        },
      },
      {
        sequence: 34,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:46:41.262Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:spec:incomplete',
        },
      },
      {
        sequence: 35,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:47:05.110Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:standards:incomplete',
        },
      },
      {
        sequence: 36,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:47:09.195Z',
          event: 'review-concluded',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:incomplete:current',
        },
      },
      {
        sequence: 37,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:47:09.219Z',
          event: 'review-delivered',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r1:delivered',
        },
      },
      {
        sequence: 38,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:56:39.100Z',
          event: 'review-handoff',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:captured',
        },
      },
      {
        sequence: 39,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:56:39.420Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:standards',
        },
      },
      {
        sequence: 40,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:56:39.450Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:spec',
        },
      },
      {
        sequence: 41,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:57:04.950Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:standards:incomplete',
        },
      },
      {
        sequence: 42,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:57:08.823Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:spec:incomplete',
        },
      },
      {
        sequence: 43,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:57:11.809Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:standards:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 44,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:57:11.815Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 45,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:57:20.256Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:spec:a2',
        },
      },
      {
        sequence: 46,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:57:20.712Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:standards:a2',
        },
      },
      {
        sequence: 47,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:58:10.981Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:spec:incomplete',
        },
      },
      {
        sequence: 48,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:58:13.668Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:standards:incomplete',
        },
      },
      {
        sequence: 49,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:58:16.157Z',
          event: 'review-concluded',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:incomplete:current',
        },
      },
    ],
    limitations: [
      "History is the Work's append-only controller record (authority); detail strings are summaries, never transcripts. Follow `nextCursor` for more.",
    ],
  },
  {
    kind: 'history',
    work_id: 'cad87cf0-c08d-4fcb-b9d0-5d31aec0ca3f',
    filter: {
      execution: null,
      role: null,
    },
    page: {
      cursor: 50,
      limit: 50,
      returned: 50,
      filtered: 163,
      total: 163,
      nextCursor: 100,
      fitted: false,
    },
    entries: [
      {
        sequence: 50,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:58:16.173Z',
          event: 'review-delivered',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r2:delivered',
        },
      },
      {
        sequence: 51,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:58:33.771Z',
          event: 'review-handoff',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:captured:closing',
        },
      },
      {
        sequence: 52,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:58:34.230Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:spec',
        },
      },
      {
        sequence: 53,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:58:34.300Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:standards',
        },
      },
      {
        sequence: 54,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:59:01.693Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:spec:incomplete',
        },
      },
      {
        sequence: 55,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:59:06.827Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 56,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:59:13.934Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:standards:incomplete',
        },
      },
      {
        sequence: 57,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:59:14.870Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:spec:a2',
        },
      },
      {
        sequence: 58,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:59:16.591Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:standards:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 59,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:59:24.648Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:standards:a2',
        },
      },
      {
        sequence: 60,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:59:59.492Z',
          event: 'reviewer-resubmission-requested',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:spec:a2:1/2',
        },
      },
      {
        sequence: 61,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T16:59:59.492Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:spec:incomplete',
        },
      },
      {
        sequence: 62,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:00:17.668Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:standards:incomplete',
        },
      },
      {
        sequence: 63,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:00:20.478Z',
          event: 'review-concluded',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:incomplete:current',
        },
      },
      {
        sequence: 64,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:00:20.497Z',
          event: 'review-delivered',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r3:delivered',
        },
      },
      {
        sequence: 65,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:00:39.769Z',
          event: 'review-handoff',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:captured:closing',
        },
      },
      {
        sequence: 66,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:00:40.180Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:standards',
        },
      },
      {
        sequence: 67,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:00:40.300Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:spec',
        },
      },
      {
        sequence: 68,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:01:02.565Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:standards:incomplete',
        },
      },
      {
        sequence: 69,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:01:07.650Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:standards:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 70,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:01:08.796Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:spec:incomplete',
        },
      },
      {
        sequence: 71,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:01:11.261Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 72,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:01:15.866Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:standards:a2',
        },
      },
      {
        sequence: 73,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:01:19.021Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:spec:a2',
        },
      },
      {
        sequence: 74,
        role: 'spec',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:01:54.441Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:spec:incomplete',
        },
      },
      {
        sequence: 75,
        role: 'standards',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:11.423Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:standards:incomplete',
        },
      },
      {
        sequence: 76,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:14.859Z',
          event: 'review-concluded',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:incomplete:current',
        },
      },
      {
        sequence: 77,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:14.878Z',
          event: 'review-delivered',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'r4:delivered',
        },
      },
      {
        sequence: 78,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:14.992Z',
          event: 'review-verified',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'not-verified:REVIEW_INCOMPLETE',
        },
      },
      {
        sequence: 79,
        role: null,
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:15.000Z',
          event: 'publication-evaluated',
          origin: 'controller-publication',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'not-publishable:REVIEW_NOT_VERIFIED,VERIFICATION:REVIEW_INCOMPLETE',
        },
      },
      {
        sequence: 80,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:20.305Z',
          event: 'preservation-refused',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail:
            'ci-wait:HEAD_NOT_PUBLISHED:HEAD 912381d4f774a17e3ce90c7430c8186f6c8ccff3 is not the tip of the Work branch on origin (652c4ab527faa2578ee42976f3eb1afda7be1b88)',
        },
      },
      {
        sequence: 81,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:44.187Z',
          event: 'preservation-accepted',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'ci-wait:912381d4f774a17e3ce90c7430c8186f6c8ccff3',
        },
      },
      {
        sequence: 82,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:44.493Z',
          event: 'builder-note-recorded',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: '2c65482e-8201-47ef-95e8-d5c4e0ae1d5d',
        },
      },
      {
        sequence: 83,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:44.517Z',
          event: 'execution-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'completed',
        },
      },
      {
        sequence: 84,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:52.584Z',
          event: 'boot-ended',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'boot-80cf7c9a-87b0-473c-ba0d-914ef51315b9:start->end:652c4ab527faa2578ee42976f3eb1afda7be1b88..unknown',
        },
      },
      {
        sequence: 85,
        role: 'builder',
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T17:02:52.592Z',
          event: 'slot-released',
          origin: 'controller-dispatch',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
      },
      {
        sequence: 86,
        role: null,
        executionId: null,
        links: {
          questionId: '053c0f40-e2f2-487c-87d7-e1ce6547971c',
        },
        entry: {
          at: '2026-12-19T17:03:14.626Z',
          event: 'question-recorded',
          origin: 'controller-dispatch',
          questionId: '053c0f40-e2f2-487c-87d7-e1ce6547971c',
          detail: 'stopped:PUBLICATION_NOT_PUBLISHABLE',
        },
      },
      {
        sequence: 87,
        role: null,
        executionId: null,
        links: {
          questionId: '053c0f40-e2f2-487c-87d7-e1ce6547971c',
        },
        entry: {
          at: '2026-12-19T17:03:17.469Z',
          event: 'question-published',
          origin: 'controller-publication',
          questionId: '053c0f40-e2f2-487c-87d7-e1ce6547971c',
          detail: 'https://github.com/Sanmoo/software-factory-durable/issues/1223#issuecomment-7871107258',
        },
      },
      {
        sequence: 88,
        role: null,
        executionId: null,
        links: {},
        entry: {
          at: '2026-12-19T18:55:49.900Z',
          event: 'retention-evaluated',
          origin: 'controller-retention',
          detail: 'retained:undelivered:0 eligible:protected:QUESTION_OPEN:053c0f40-e2f2-487c-87d7-e1ce6547971c',
        },
      },
      {
        sequence: 89,
        role: null,
        executionId: null,
        links: {
          questionId: '053c0f40-e2f2-487c-87d7-e1ce6547971c',
        },
        entry: {
          at: '2026-12-19T18:56:05.063Z',
          event: 'question-answered',
          origin: 'github-comment',
          questionId: '053c0f40-e2f2-487c-87d7-e1ce6547971c',
          detail: 'github-comment:7872786409',
        },
      },
      {
        sequence: 90,
        role: null,
        executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        links: {
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
        },
        entry: {
          at: '2026-12-19T18:57:56.791Z',
          event: 'recovery-requested',
          origin: 'controller-budget',
          executionId: 'c7eed254-db26-401c-a56c-81b6dfcb1534',
          detail: 'question-continue:PUBLICATION_NOT_PUBLISHABLE; wait 5s',
        },
      },
      {
        sequence: 91,
        role: null,
        executionId: null,
        links: {},
        entry: {
          at: '2026-12-19T18:57:56.791Z',
          event: 'resume-accepted',
          origin: 'controller-dispatch',
          detail: 'factory-question-053c0f40-e2f2-487c-87d7-e1ce6547971c:PUBLICATION_NOT_PUBLISHABLE',
        },
      },
      {
        sequence: 92,
        role: null,
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:00:03.402Z',
          event: 'budget-reserved',
          origin: 'controller-budget',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'recoveries',
        },
      },
      {
        sequence: 93,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:00:03.408Z',
          event: 'execution-reserved',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
      },
      {
        sequence: 94,
        role: null,
        executionId: null,
        links: {},
        entry: {
          at: '2026-12-19T19:00:04.892Z',
          event: 'environment-evaluated',
          origin: 'controller-dispatch',
          detail:
            'environment-base:d4c9dfa001a7fe0b22384a33815be0101d1f5c97f3b299d8e4bb900f6fc8f756:e5b18d44d53611b8aefcead268eedb47071e4ac6a5d82e7eea03a50bbe89269f:90aad89b92979812318c9429961284bfe744bc862f82d8fe50ea9e4e009a53ab:reused',
        },
      },
      {
        sequence: 95,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:00:04.891Z',
          event: 'execution-prepared',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
      },
      {
        sequence: 96,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:00:41.325Z',
          event: 'execution-booted',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
      },
      {
        sequence: 97,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:00:43.605Z',
          event: 'activation-requested',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
      },
      {
        sequence: 98,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:00:44.002Z',
          event: 'execution-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: '71a8c130-2dfd-4a21-ad44-a92897249958',
        },
      },
      {
        sequence: 99,
        role: null,
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:00:44.003Z',
          event: 'budget-consumed',
          origin: 'controller-budget',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'recoveries',
        },
      },
    ],
    limitations: [
      "History is the Work's append-only controller record (authority); detail strings are summaries, never transcripts. Follow `nextCursor` for more.",
    ],
  },
  {
    kind: 'history',
    work_id: 'cad87cf0-c08d-4fcb-b9d0-5d31aec0ca3f',
    filter: {
      execution: null,
      role: null,
    },
    page: {
      cursor: 100,
      limit: 50,
      returned: 50,
      filtered: 163,
      total: 163,
      nextCursor: 150,
      fitted: false,
    },
    entries: [
      {
        sequence: 100,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:01:08.044Z',
          event: 'review-handoff',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:captured',
        },
      },
      {
        sequence: 101,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:01:08.428Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:spec',
        },
      },
      {
        sequence: 102,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:01:08.479Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:standards',
        },
      },
      {
        sequence: 103,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:01:57.705Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:standards:incomplete',
        },
      },
      {
        sequence: 104,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:01:58.461Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:spec:incomplete',
        },
      },
      {
        sequence: 105,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:02:03.520Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:standards:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 106,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:02:03.535Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 107,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:02:11.996Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:standards:a2',
        },
      },
      {
        sequence: 108,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:02:12.010Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:spec:a2',
        },
      },
      {
        sequence: 109,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:03:02.404Z',
          event: 'reviewer-resubmission-requested',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:spec:a2:1/2',
        },
      },
      {
        sequence: 110,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:03:02.404Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:spec:incomplete',
        },
      },
      {
        sequence: 111,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:03:21.713Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:standards:incomplete',
        },
      },
      {
        sequence: 112,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:03:25.437Z',
          event: 'review-concluded',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:incomplete:current',
        },
      },
      {
        sequence: 113,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:03:25.467Z',
          event: 'review-delivered',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r5:delivered',
        },
      },
      {
        sequence: 114,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:03:41.336Z',
          event: 'review-handoff',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:captured:closing',
        },
      },
      {
        sequence: 115,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:03:42.100Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:spec',
        },
      },
      {
        sequence: 116,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:03:42.129Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:standards',
        },
      },
      {
        sequence: 117,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:04:32.940Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:standards:incomplete',
        },
      },
      {
        sequence: 118,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:04:37.190Z',
          event: 'reviewer-resubmission-requested',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:spec:a1:2/2',
        },
      },
      {
        sequence: 119,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:04:37.190Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:spec:incomplete',
        },
      },
      {
        sequence: 120,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:04:38.499Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:standards:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 121,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:04:39.752Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 122,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:04:47.022Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:standards:a2',
        },
      },
      {
        sequence: 123,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:04:47.607Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:spec:a2',
        },
      },
      {
        sequence: 124,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:05:25.549Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:spec:incomplete',
        },
      },
      {
        sequence: 125,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:05:49.570Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:standards:incomplete',
        },
      },
      {
        sequence: 126,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:05:52.090Z',
          event: 'review-concluded',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:incomplete:current',
        },
      },
      {
        sequence: 127,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:05:52.110Z',
          event: 'review-delivered',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r6:delivered',
        },
      },
      {
        sequence: 128,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:06.824Z',
          event: 'review-handoff',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:captured:closing',
        },
      },
      {
        sequence: 129,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:07.219Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:spec',
        },
      },
      {
        sequence: 130,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:07.267Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:standards',
        },
      },
      {
        sequence: 131,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:33.328Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:standards:incomplete',
        },
      },
      {
        sequence: 132,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:38.628Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:standards:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 133,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:41.631Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:spec:incomplete',
        },
      },
      {
        sequence: 134,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:44.945Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 135,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:46.254Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:standards:a2',
        },
      },
      {
        sequence: 136,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:06:52.518Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:spec:a2',
        },
      },
      {
        sequence: 137,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:07:39.312Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:standards:incomplete',
        },
      },
      {
        sequence: 138,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:07:45.466Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:spec:incomplete',
        },
      },
      {
        sequence: 139,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:07:48.743Z',
          event: 'review-concluded',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:incomplete:current',
        },
      },
      {
        sequence: 140,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:07:48.757Z',
          event: 'review-delivered',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r7:delivered',
        },
      },
      {
        sequence: 141,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:03.637Z',
          event: 'review-handoff',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:captured:closing',
        },
      },
      {
        sequence: 142,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:04.000Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:standards',
        },
      },
      {
        sequence: 143,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:04.025Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:spec',
        },
      },
      {
        sequence: 144,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:29.863Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:standards:incomplete',
        },
      },
      {
        sequence: 145,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:35.002Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:standards:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 146,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:37.850Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:spec:incomplete',
        },
      },
      {
        sequence: 147,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:41.088Z',
          event: 'reviewer-retried',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:spec:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:wait:5s:retry:1/2',
        },
      },
      {
        sequence: 148,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:42.710Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:standards:a2',
        },
      },
      {
        sequence: 149,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:08:49.009Z',
          event: 'reviewer-started',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:spec:a2',
        },
      },
    ],
    limitations: [
      "History is the Work's append-only controller record (authority); detail strings are summaries, never transcripts. Follow `nextCursor` for more.",
    ],
  },
  {
    kind: 'history',
    work_id: 'cad87cf0-c08d-4fcb-b9d0-5d31aec0ca3f',
    filter: {
      execution: null,
      role: null,
    },
    page: {
      cursor: 150,
      limit: 50,
      returned: 13,
      filtered: 163,
      total: 163,
      nextCursor: null,
      fitted: false,
    },
    entries: [
      {
        sequence: 150,
        role: 'standards',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:29.905Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:standards:incomplete',
        },
      },
      {
        sequence: 151,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:37.509Z',
          event: 'reviewer-resubmission-requested',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:spec:a2:1/2',
        },
      },
      {
        sequence: 152,
        role: 'spec',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:37.509Z',
          event: 'reviewer-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:spec:incomplete',
        },
      },
      {
        sequence: 153,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:40.611Z',
          event: 'review-concluded',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:incomplete:current',
        },
      },
      {
        sequence: 154,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:40.629Z',
          event: 'review-delivered',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'r8:delivered',
        },
      },
      {
        sequence: 155,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:40.711Z',
          event: 'review-verified',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'not-verified:REVIEW_INCOMPLETE',
        },
      },
      {
        sequence: 156,
        role: null,
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:40.720Z',
          event: 'publication-evaluated',
          origin: 'controller-publication',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'not-publishable:REVIEW_NOT_VERIFIED,VERIFICATION:REVIEW_INCOMPLETE',
        },
      },
      {
        sequence: 157,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:47.587Z',
          event: 'preservation-accepted',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'ci-wait:912381d4f774a17e3ce90c7430c8186f6c8ccff3',
        },
      },
      {
        sequence: 158,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:47.960Z',
          event: 'execution-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'completed',
        },
      },
      {
        sequence: 159,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:56.571Z',
          event: 'boot-ended',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
          detail: 'boot-1f2264da-419e-49ba-ae43-6a648fd85ffe:start->end:912381d4f774a17e3ce90c7430c8186f6c8ccff3..unknown',
        },
      },
      {
        sequence: 160,
        role: 'builder',
        executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        links: {
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
        entry: {
          at: '2026-12-19T19:09:56.582Z',
          event: 'slot-released',
          origin: 'controller-dispatch',
          executionId: '373b9c22-55f9-4e29-8975-8c201ae8a318',
        },
      },
      {
        sequence: 161,
        role: null,
        executionId: null,
        links: {
          questionId: '27ac4304-3920-4d39-905a-ec3a9d3fa7e9',
        },
        entry: {
          at: '2026-12-19T19:11:18.818Z',
          event: 'question-recorded',
          origin: 'controller-dispatch',
          questionId: '27ac4304-3920-4d39-905a-ec3a9d3fa7e9',
          detail: 'stopped:PUBLICATION_NOT_PUBLISHABLE',
        },
      },
      {
        sequence: 162,
        role: null,
        executionId: null,
        links: {
          questionId: '27ac4304-3920-4d39-905a-ec3a9d3fa7e9',
        },
        entry: {
          at: '2026-12-19T19:11:22.132Z',
          event: 'question-published',
          origin: 'controller-publication',
          questionId: '27ac4304-3920-4d39-905a-ec3a9d3fa7e9',
          detail: 'https://github.com/Sanmoo/software-factory-durable/issues/1223#issuecomment-7873086236',
        },
      },
    ],
    limitations: [
      "History is the Work's append-only controller record (authority); detail strings are summaries, never transcripts. Follow `nextCursor` for more.",
    ],
  },
];
