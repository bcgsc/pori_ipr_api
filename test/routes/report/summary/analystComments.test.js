const supertest = require('supertest');
const getPort = require('get-port');
const db = require('../../../../app/models');

// get test user info
const CONFIG = require('../../../../app/config');
const {listen} = require('../../../../app');

CONFIG.set('env', 'test');
const {username, password} = CONFIG.get('testing');

let server;
let request;

// Start API
beforeAll(async () => {
  const port = await getPort({port: CONFIG.get('web:port')});
  server = await listen(port);
  request = supertest(server);
});

describe('/reports/{REPORTID}/summary/analyst-comments', () => {
  let report;

  beforeAll(async () => {
    // Get genomic template
    const template = await db.models.template.findOne({where: {name: 'genomic'}});
    // create a report to be used in tests
    // TODO: Update report upload to report mocking once metadata is simplified
    // const project = await db.models.project.findOne(); // any project is fine
    report = await db.models.report.create({
      templateId: template.id,
      patientId: 'PATIENT1234',
    });

    // Create initial comment to be tested
    await request
      .put(`/api/reports/${report.ident}/summary/analyst-comments`)
      .auth(username, password)
      .type('json')
      .send({comments: 'This is the first comment'})
      .expect(200);
  });

  test('GET / comment - 200 Success', async () => {
    // Test GET endpoint and also if comment was created successfully
    const res = await request
      .get(`/api/reports/${report.ident}/summary/analyst-comments`)
      .auth(username, password)
      .type('json')
      .expect(200);

    expect(res.body).toEqual(expect.objectContaining({
      ident: expect.any(String),
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      comments: expect.any(String),
    }));
  });

  describe('PUT', () => {
    // Tests for PUT endpoints
    describe('Test PUT comments', () => {
      // Tests for adding/editing comments
      test('PUT / comment - 200 Success', async () => {
        const res = await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'This is another comment'})
          .expect(200);

        expect(res.body).toEqual(expect.objectContaining({
          ident: expect.any(String),
          comments: 'This is another comment',
        }));
      });

      test('PUT / comment - 404 Report not found', async () => {
        await request
          .put('/api/reports/NOT_REPORT/summary/analyst-comments')
          .auth(username, password)
          .type('json')
          .send({comments: 'This is a sample comment'})
          .expect(404);
      });
    });

    describe('Test PUT stale check', () => {
      const getCurrent = async () => {
        const res = await request
          .get(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .expect(200);
        return res.body;
      };

      test('PUT / comment - 200 with matching updatedAt', async () => {
        const current = await getCurrent();

        const res = await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Saved with a fresh timestamp', updatedAt: current.updatedAt})
          .expect(200);

        expect(res.body.comments).toBe('Saved with a fresh timestamp');
        expect(res.body.updatedAt).not.toBe(current.updatedAt);
      });

      test('PUT / comment - 409 with stale updatedAt', async () => {
        const stale = await getCurrent();

        // Another session saves first
        await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Saved by the other tab', updatedAt: stale.updatedAt})
          .expect(200);
        const latest = await getCurrent();

        const res = await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Saved by the stale tab', updatedAt: stale.updatedAt})
          .expect(409);

        expect(res.body.error.message).toContain('changed');
        expect(res.body.updatedAt).toBe(latest.updatedAt);
        expect((await getCurrent()).comments).toBe('Saved by the other tab');
      });

      test('PUT / comment - 409 with a future updatedAt', async () => {
        const current = await getCurrent();
        const future = new Date(new Date(current.updatedAt).getTime() + 60000).toISOString();

        await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Saved from the future', updatedAt: future})
          .expect(409);
      });

      test('PUT / comment - 409 with null updatedAt when comments exist', async () => {
        await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Thought there were none', updatedAt: null})
          .expect(409);
      });

      test('PUT / comment - 400 with malformed updatedAt', async () => {
        await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Bad timestamp', updatedAt: 'not-a-date'})
          .expect(400);
      });

      test('PUT / comment - 200 without updatedAt skips the check', async () => {
        const res = await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Saved without a timestamp'})
          .expect(200);

        expect(res.body.comments).toBe('Saved without a timestamp');
      });

      test('PUT / comment - 409 keeps signatures', async () => {
        const user = await db.models.user.findOne({where: {username}});
        const [signature] = await db.models.signatures.findOrCreate({
          where: {reportId: report.id},
          defaults: {reportId: report.id},
        });
        await signature.update({authorId: user.id, authorSignedAt: new Date()});
        const current = await getCurrent();

        await request
          .put(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Should not revoke', updatedAt: new Date(0).toISOString()})
          .expect(409);

        await signature.reload();
        expect(signature.authorId).toBe(user.id);
        expect((await getCurrent()).updatedAt).toBe(current.updatedAt);
      });
    });

    describe('Test PUT stale check when no comments exist', () => {
      let emptyReport;

      // One report for both tests, as the force delete is slow; the 409 must run first
      beforeAll(async () => {
        const template = await db.models.template.findOne({where: {name: 'genomic'}});
        emptyReport = await db.models.report.create({
          templateId: template.id,
          patientId: 'PATIENT1234',
        });
      });

      test('PUT / comment - 409 when expecting comments that do not exist', async () => {
        await request
          .put(`/api/reports/${emptyReport.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'Expected an existing comment', updatedAt: new Date().toISOString()})
          .expect(409);
      });

      test('PUT / comment - 200 creates with null updatedAt', async () => {
        const res = await request
          .put(`/api/reports/${emptyReport.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .send({comments: 'First comment', updatedAt: null})
          .expect(200);

        expect(res.body.comments).toBe('First comment');
      });

      afterAll(async () => {
        return db.models.report.destroy({where: {ident: emptyReport.ident}, force: true});
      });
    });
  });

  describe('DELETE', () => {
    // Tests for DELETE endpoints
    describe('Test DELETE comments', () => {
      // Test for deleting analysis comments
      test('DELETE / comment - 204 Success', async () => {
        await request
          .delete(`/api/reports/${report.ident}/summary/analyst-comments`)
          .auth(username, password)
          .type('json')
          .expect(204);
      });
    });
  });

  afterAll(async () => {
    // Delete newly created report and all of it's components
    // indirectly by force deleting the report
    return db.models.report.destroy({where: {ident: report.ident}, force: true});
  });
});

afterAll(async () => {
  global.gc && global.gc();
  await server.close();
});
