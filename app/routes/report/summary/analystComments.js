const HTTP_STATUS = require('http-status-codes');
const express = require('express');
const validateAgainstSchema = require('../../../libs/validateAgainstSchema');
const schemaGenerator = require('../../../schemas/schemaGenerator');
const {REPORT_UPDATE_BASE_URI} = require('../../../constants');

const router = express.Router({mergeParams: true});
const db = require('../../../models');

const logger = require('../../../log');
const {sanitizeHtml} = require('../../../libs/helperFunctions');

// Optional optimistic-concurrency token: the updatedAt the client last loaded
const UPDATED_AT_PROPERTY = {
  updatedAt: {type: ['string', 'null'], format: 'date-time'},
};

// Generate schema's
const updateSchema = schemaGenerator(db.models.analystComments, {
  baseUri: REPORT_UPDATE_BASE_URI, nothingRequired: true, properties: UPDATED_AT_PROPERTY,
});

/**
 * Whether the client's copy of the comments is out of date.
 *
 * Any mismatch is stale, not only an older timestamp, so a client cannot
 * skip the check by sending a future date. A null expectedUpdatedAt means
 * the client saw no comments, which is stale once a record exists.
 *
 * @param {object|null} record - Current analyst comments record, if any
 * @param {string|null} expectedUpdatedAt - updatedAt the client last loaded
 * @returns {boolean} - True if the client's copy is stale
 */
const isStale = (record, expectedUpdatedAt) => {
  if (!record) {
    return expectedUpdatedAt !== null;
  }
  if (expectedUpdatedAt === null) {
    return true;
  }
  return new Date(expectedUpdatedAt).getTime() !== record.updatedAt.getTime();
};

// Middleware for analyst comments
router.use('/', async (req, res, next) => {
  // Get Patient Information for report
  // Not found is allowed!
  try {
    req.analystComments = await db.models.analystComments.findOne({
      where: {reportId: req.report.id},
    });
    return next();
  } catch (error) {
    logger.error(`Unable to query analyst comments for ${req.report.patientId} with error ${error}`);
    return res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({error: {message: `Unable to query analyst comments for ${req.report.patientId}`}});
  }
});

// Handle requests for analyst comments
router.route('/')
  .get((req, res) => {
    if (req.analystComments) {
      return res.json(req.analystComments.view('public'));
    }
    return res.json(null);
  })
  .put(async (req, res) => {
    if (req.analystComments) {
      try {
        // validate against the model
        validateAgainstSchema(updateSchema, req.body, false);
      } catch (err) {
        const message = `There was an error updating the analyst comment ${err}`;
        logger.error(message);
        return res.status(HTTP_STATUS.BAD_REQUEST).json({error: {message}});
      }
    }

    /* updatedAt is only a staleness check and is never written. Omitting it
    skips the check, which keeps callers like pori_ipr_python working. */
    const {updatedAt: expectedUpdatedAt, ...data} = req.body;
    data.text = sanitizeHtml(data.text);

    try {
      const result = await db.transaction(async (transaction) => {
        // Re-read under a row lock so two concurrent saves cannot both pass the check
        const current = await db.models.analystComments.findOne({
          where: {reportId: req.report.id},
          lock: transaction.LOCK.UPDATE,
          transaction,
        });

        if (expectedUpdatedAt !== undefined && isStale(current, expectedUpdatedAt)) {
          return {conflict: true, current};
        }

        if (!current) {
          return {
            record: await db.models.analystComments.create(
              {...data, reportId: req.report.id},
              {transaction},
            ),
          };
        }
        await current.update(data, {userId: req.user.id, transaction});
        return {record: current};
      });

      if (result.conflict) {
        const currentUpdatedAt = result.current?.updatedAt ?? null;
        const changedAt = currentUpdatedAt?.toISOString() ?? null;
        logger.warn(
          `Rejected stale analyst comments update for report ${req.report.ident}: `
          + `client had ${expectedUpdatedAt}, current is ${changedAt}`,
        );
        const message = (changedAt)
          ? `Analyst comments were changed at ${changedAt} since you loaded them. `
            + 'Reload the latest comments before saving.'
          : 'Analyst comments were deleted since you loaded them. Reload before saving.';
        return res.status(HTTP_STATUS.CONFLICT).json({error: {message}, updatedAt: changedAt});
      }

      req.analystComments = result.record;
      return res.json(req.analystComments.view('public'));
    } catch (error) {
      logger.error(`Unable to save analysis comments ${error}`);
      return res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
        .json({error: {message: 'Unable to save analysis comments'}});
    }
  })
  .delete(async (req, res) => {
    if (!req.analystComments) {
      logger.error('Unable to find analysis comments to delete');
      return res.status(HTTP_STATUS.NOT_FOUND).json({error: {message: 'Unable to find analysis comments to delete'}});
    }

    try {
      await req.analystComments.destroy();
      return res.status(HTTP_STATUS.NO_CONTENT).send();
    } catch (error) {
      logger.error(`Unable to delete analysis comments ${error}`);
      return res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({error: {message: 'Unable to delete analysis comments'}});
    }
  });

module.exports = router;
