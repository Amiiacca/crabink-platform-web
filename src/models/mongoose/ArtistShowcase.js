/**
 * CrabInk ArtistShowcase Mongoose Model
 *
 * Stores flexible, creator-defined portfolio content (samples, mediums, tags,
 * style notes, social links, and custom commission intake field definitions)
 * linked 1:1 to PostgreSQL `artist_profiles.user_id` via `postgresUserId`.
 *
 * Constitution Rule 3 Compliance:
 *   - NEVER stores authoritative order states, pricing contracts, or payment flags.
 *   - Enforces `strict: true` and `strictQuery: true` so unmodeled fields are stripped.
 *   - Provides and enforces recursive NoSQL operator-injection validation (`$` keys).
 */

import mongoose from 'mongoose';

const { Schema } = mongoose;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_URL_REGEX = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
// Uploaded portfolio images (docs/openapi.json PortfolioSample.imageUrl); the request
// validator also checks that the decoded bytes match the declared type.
const DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_IMAGE_SRC_LENGTH = 300000;
const isImageSrc = (v) => typeof v === 'string' && v.length <= MAX_IMAGE_SRC_LENGTH
  && (HTTP_URL_REGEX.test(v) || DATA_IMAGE_REGEX.test(v));
const SAFE_FIELD_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{1,49}$/;

/**
 * Recursively inspects untrusted user input and throws an error if any object
 * key begins with `$` or contains `.` (MongoDB operator / dotted-path injection).
 *
 * @param {unknown} value
 * @param {string} [path='payload']
 */
export function assertNoMongoOperators(value, path = 'payload') {
  if (value === null || value === undefined || typeof value !== 'object') {
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoMongoOperators(value[i], `${path}[${i}]`);
    }
    return;
  }

  // Reject Date/RegExp/ObjectId surprises only if plain objects contain forbidden keys
  if (value instanceof Date || value instanceof RegExp) {
    return;
  }

  for (const key of Object.keys(value)) {
    if (key.startsWith('$') || key.includes('.')) {
      const err = new Error(
        `Disallowed MongoDB operator or dotted key "${key}" at ${path}`
      );
      err.code = 'MONGO_OPERATOR_INJECTION';
      err.statusCode = 422;
      throw err;
    }
    assertNoMongoOperators(value[key], `${path}.${key}`);
  }
}

const normalizeTagList = (values) => {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const normalized = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().toLowerCase();
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      normalized.push(cleaned);
    }
  }
  return normalized;
};

const dimensionsSchema = new Schema(
  {
    width: {
      type: Number,
      min: [1, 'Width must be positive'],
      max: [100000, 'Width exceeds maximum allowed value'],
    },
    height: {
      type: Number,
      min: [1, 'Height must be positive'],
      max: [100000, 'Height exceeds maximum allowed value'],
    },
    unit: {
      type: String,
      enum: ['px', 'in', 'cm'],
      default: 'px',
    },
  },
  { _id: false, strict: true }
);

const portfolioSampleSchema = new Schema(
  {
    title: {
      type: String,
      required: [true, 'Sample title is required'],
      trim: true,
      minlength: [1, 'Sample title cannot be empty'],
      maxlength: [120, 'Sample title cannot exceed 120 characters'],
    },
    description: {
      type: String,
      trim: true,
      maxlength: [1000, 'Sample description cannot exceed 1000 characters'],
      default: '',
    },
    imageUrl: {
      type: String,
      required: [true, 'Sample imageUrl is required'],
      trim: true,
      validate: {
        validator: isImageSrc,
        message: 'Sample imageUrl must be an http(s) URL or a PNG, JPEG, WebP or GIF data:image URL',
      },
    },
    thumbnailUrl: {
      type: String,
      trim: true,
      validate: {
        validator: (v) => !v || isImageSrc(v),
        message: 'Sample thumbnailUrl must be an http(s) URL or a PNG, JPEG, WebP or GIF data:image URL',
      },
    },
    medium: {
      type: String,
      required: [true, 'Sample medium is required'],
      trim: true,
      lowercase: true,
      minlength: [1, 'Sample medium cannot be empty'],
      maxlength: [60, 'Sample medium cannot exceed 60 characters'],
    },
    tags: {
      type: [String],
      set: normalizeTagList,
      default: [],
      validate: {
        validator: (arr) =>
          arr.length <= 15 && arr.every((tag) => tag.length <= 40),
        message: 'A sample can have at most 15 tags (each <= 40 characters)',
      },
    },
    createdYear: {
      type: Number,
      min: [1970, 'createdYear must be >= 1970'],
      max: [2100, 'createdYear must be <= 2100'],
    },
    dimensions: {
      type: dimensionsSchema,
      default: undefined,
    },
    isFeatured: {
      type: Boolean,
      default: false,
    },
    isNsfw: {
      type: Boolean,
      default: false,
    },
    displayOrder: {
      type: Number,
      default: 0,
      min: [0, 'displayOrder must be >= 0'],
      max: [1000, 'displayOrder must be <= 1000'],
    },
  },
  {
    _id: true,
    strict: true,
    timestamps: true,
  }
);

const styleNotesSchema = new Schema(
  {
    summary: {
      type: String,
      trim: true,
      maxlength: [2000, 'Style summary cannot exceed 2000 characters'],
      default: '',
    },
    willDraw: {
      type: [String],
      default: [],
      validate: {
        validator: (arr) =>
          arr.length <= 30 &&
          arr.every((item) => typeof item === 'string' && item.trim().length > 0 && item.length <= 80),
        message: 'willDraw supports up to 30 non-empty entries (<= 80 chars each)',
      },
    },
    wontDraw: {
      type: [String],
      default: [],
      validate: {
        validator: (arr) =>
          arr.length <= 30 &&
          arr.every((item) => typeof item === 'string' && item.trim().length > 0 && item.length <= 80),
        message: 'wontDraw supports up to 30 non-empty entries (<= 80 chars each)',
      },
    },
    workflowHighlights: {
      type: String,
      trim: true,
      maxlength: [1500, 'workflowHighlights cannot exceed 1500 characters'],
      default: '',
    },
    toolsUsed: {
      type: [String],
      default: [],
      validate: {
        validator: (arr) =>
          arr.length <= 20 &&
          arr.every((item) => typeof item === 'string' && item.trim().length > 0 && item.length <= 60),
        message: 'toolsUsed supports up to 20 non-empty entries (<= 60 chars each)',
      },
    },
  },
  { _id: false, strict: true }
);

const customIntakeFieldSchema = new Schema(
  {
    fieldKey: {
      type: String,
      required: [true, 'Intake fieldKey is required'],
      trim: true,
      validate: {
        validator: (v) => SAFE_FIELD_KEY_REGEX.test(v),
        message:
          'fieldKey must start with a letter and contain only letters, digits, or underscores (2-50 chars)',
      },
    },
    label: {
      type: String,
      required: [true, 'Intake field label is required'],
      trim: true,
      minlength: [1, 'Intake field label cannot be empty'],
      maxlength: [120, 'Intake field label cannot exceed 120 characters'],
    },
    fieldType: {
      type: String,
      required: [true, 'Intake fieldType is required'],
      enum: ['TEXT', 'TEXTAREA', 'SELECT', 'MULTISELECT', 'NUMBER', 'BOOLEAN', 'URL'],
    },
    required: {
      type: Boolean,
      default: false,
    },
    placeholder: {
      type: String,
      trim: true,
      maxlength: [200, 'placeholder cannot exceed 200 characters'],
      default: '',
    },
    helpText: {
      type: String,
      trim: true,
      maxlength: [300, 'helpText cannot exceed 300 characters'],
      default: '',
    },
    options: {
      type: [String],
      default: [],
      validate: [
        {
          validator: (arr) =>
            arr.length <= 30 &&
            arr.every((opt) => typeof opt === 'string' && opt.trim().length > 0 && opt.length <= 100),
          message: 'options supports up to 30 non-empty strings (<= 100 chars each)',
        },
        {
          validator(arr) {
            if (this.fieldType === 'SELECT' || this.fieldType === 'MULTISELECT') {
              return Array.isArray(arr) && arr.length >= 2;
            }
            return true;
          },
          message: 'SELECT and MULTISELECT intake fields must define at least 2 options',
        },
      ],
    },
    maxLength: {
      type: Number,
      min: [1, 'maxLength must be >= 1'],
      max: [5000, 'maxLength must be <= 5000'],
    },
  },
  { _id: false, strict: true }
);

const socialLinkSchema = new Schema(
  {
    platform: {
      type: String,
      required: [true, 'Social link platform is required'],
      trim: true,
      lowercase: true,
      maxlength: [40, 'Platform name cannot exceed 40 characters'],
    },
    url: {
      type: String,
      required: [true, 'Social link URL is required'],
      trim: true,
      validate: {
        validator: (v) => HTTP_URL_REGEX.test(v),
        message: 'Social link URL must be a valid http(s) URL',
      },
    },
  },
  { _id: false, strict: true }
);

const artistShowcaseSchema = new Schema(
  {
    postgresUserId: {
      type: String,
      required: [true, 'postgresUserId is required'],
      unique: true,
      immutable: true,
      trim: true,
      lowercase: true,
      validate: {
        validator: (v) => UUID_REGEX.test(v),
        message: 'postgresUserId must be a valid UUID matching PostgreSQL users.id',
      },
    },
    mediums: {
      type: [String],
      set: normalizeTagList,
      default: [],
      validate: {
        validator: (arr) =>
          arr.length <= 20 && arr.every((m) => m.length <= 60),
        message: 'At most 20 mediums (each <= 60 characters) are allowed',
      },
    },
    tags: {
      type: [String],
      set: normalizeTagList,
      default: [],
      validate: {
        validator: (arr) =>
          arr.length <= 30 && arr.every((t) => t.length <= 40),
        message: 'At most 30 tags (each <= 40 characters) are allowed',
      },
    },
    styleNotes: {
      type: styleNotesSchema,
      default: () => ({}),
    },
    portfolioSamples: {
      type: [portfolioSampleSchema],
      default: [],
      validate: {
        validator: (arr) => arr.length <= 50,
        message: 'At most 50 portfolio samples are allowed per artist showcase',
      },
    },
    customIntakeFields: {
      type: [customIntakeFieldSchema],
      default: [],
      validate: [
        {
          validator: (arr) => arr.length <= 25,
          message: 'At most 25 custom intake fields are allowed',
        },
        {
          validator: (arr) => {
            const keys = arr.map((f) => f.fieldKey);
            return new Set(keys).size === keys.length;
          },
          message: 'customIntakeFields must have unique fieldKey values',
        },
      ],
    },
    socialLinks: {
      type: [socialLinkSchema],
      default: [],
      validate: {
        validator: (arr) => arr.length <= 10,
        message: 'At most 10 social links are allowed',
      },
    },
  },
  {
    collection: 'artist_showcases',
    timestamps: true,
    strict: true,
    strictQuery: true,
    minimize: false,
    versionKey: false,
  }
);

// Indexes for creator discovery & filtering
artistShowcaseSchema.index({ mediums: 1 });
artistShowcaseSchema.index({ tags: 1 });
artistShowcaseSchema.index(
  {
    mediums: 'text',
    tags: 'text',
    'styleNotes.summary': 'text',
    'portfolioSamples.title': 'text',
    'portfolioSamples.tags': 'text',
  },
  {
    name: 'idx_artist_showcase_text_search',
    weights: {
      mediums: 8,
      tags: 6,
      'portfolioSamples.title': 5,
      'portfolioSamples.tags': 4,
      'styleNotes.summary': 2,
    },
  }
);

// Static helper for services/controllers to sanitize untrusted input before MongoDB calls
artistShowcaseSchema.statics.assertSafeInput = function assertSafeInput(payload) {
  assertNoMongoOperators(payload);
  return payload;
};

const ArtistShowcase =
  mongoose.models.ArtistShowcase ||
  mongoose.model('ArtistShowcase', artistShowcaseSchema);

export default ArtistShowcase;
