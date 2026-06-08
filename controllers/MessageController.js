import getPrismaInstance from "../utils/PrismaClient.js";
import { renameSync } from "fs";

// ─────────────────────────────────────────────────────────────────────────────
// SHARED SELECT / INCLUDE SHAPES
// ─────────────────────────────────────────────────────────────────────────────

const userSelect = {
  select: {
    id: true,
    name: true,
    email: true,
    profilePicture: true,
    about: true,
    languageCode: true,
    language: {
      select: {
        code: true,
        nameEnglish: true,
        nameNative: true,
        flagEmoji: true,
        rtl: true,
        script: true,
      },
    },
  },
};

// Full include for a NewMessage — translations, reads, reactions, attachments
const newMessageInclude = {
  sender: userSelect,
  language: true, // originalLanguage → Languages
  translations: true, // MessageTranslations[]
  reads: true, // MessageReads[]
  reactions: true, // MessageReactions[]
  attachments: true, // MediaAttachments[]
  parent: {
    // threaded reply parent (shallow)
    select: {
      id: true,
      originalContent: true,
      originalLanguage: true,
      senderId: true,
    },
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

// ── In-memory cache for conversation lookups ──────────────────────────────
// Key: "self:userIdA" or "direct:min(a,b):max(a,b)"
// Invalidate on creation so race conditions stay safe
const conversationCache = new Map();

const getCacheKey = (userIdA, userIdB, isSelf) =>
  isSelf
    ? `self:${userIdA}`
    : `direct:${Math.min(userIdA, userIdB)}:${Math.max(userIdA, userIdB)}`;

/**
 * Find or create the single 'direct' Conversation between two users.
 * Keeps the API surface identical to the old controller while migrating
 * the storage layer to Conversations + NewMessages.
 * Handles race conditions with a retry on unique-constraint violations.
 */
async function getOrCreateDirectConversation(prisma, userIdA, userIdB) {
  const isSelf = userIdA === userIdB;
  const cacheKey = getCacheKey(userIdA, userIdB, isSelf);

  // ── Cache hit: skip DB entirely ───────────────────────────────────────────
  if (conversationCache.has(cacheKey)) {
    return conversationCache.get(cacheKey);
  }

  if (isSelf) {
    // ── Self branch: fetch conversation and user language in parallel ────────
    const [existingSelf, user] = await Promise.all([
      prisma.conversations.findFirst({
        where: {
          type: "self",
          members: { some: { userId: userIdA } },
        },
        include: { members: true },
      }),
      prisma.users.findUnique({
        where: { id: userIdA },
        select: { languageCode: true },
      }),
    ]);

    if (existingSelf) {
      conversationCache.set(cacheKey, existingSelf);
      return existingSelf;
    }

    const lang = user?.languageCode ?? "en";

    try {
      const created = await prisma.conversations.create({
        data: {
          type: "self",
          createdBy: userIdA,
          members: {
            create: [
              { userId: userIdA, preferredLanguage: lang, role: "member" },
            ],
          },
        },
        include: { members: true },
      });

      conversationCache.set(cacheKey, created);
      return created;
    } catch (err) {
      if (err?.code === "P2002") {
        const raceWinner = await prisma.conversations.findFirst({
          where: { type: "self", members: { some: { userId: userIdA } } },
          include: { members: true },
        });
        if (raceWinner) {
          conversationCache.set(cacheKey, raceWinner);
          return raceWinner;
        }
      }
      throw err;
    }
  }

  // ── Direct branch: fetch conversation and both user languages in parallel ──
  const [existing, userA, userB] = await Promise.all([
    prisma.conversations.findFirst({
      where: {
        type: "direct",
        AND: [
          { members: { some: { userId: userIdA } } },
          { members: { some: { userId: userIdB } } },
        ],
      },
      include: { members: true },
    }),
    prisma.users.findUnique({
      where: { id: userIdA },
      select: { languageCode: true },
    }),
    prisma.users.findUnique({
      where: { id: userIdB },
      select: { languageCode: true },
    }),
  ]);

  if (existing) {
    conversationCache.set(cacheKey, existing);
    return existing;
  }

  const langA = userA?.languageCode ?? "en";
  const langB = userB?.languageCode ?? "en";

  try {
    const created = await prisma.conversations.create({
      data: {
        type: "direct",
        createdBy: userIdA,
        members: {
          create: [
            { userId: userIdA, preferredLanguage: langA, role: "member" },
            { userId: userIdB, preferredLanguage: langB, role: "member" },
          ],
        },
      },
      include: { members: true },
    });

    conversationCache.set(cacheKey, created);
    return created;
  } catch (err) {
    if (err?.code === "P2002") {
      const raceWinner = await prisma.conversations.findFirst({
        where: {
          type: "direct",
          AND: [
            { members: { some: { userId: userIdA } } },
            { members: { some: { userId: userIdB } } },
          ],
        },
        include: { members: true },
      });
      if (raceWinner) {
        conversationCache.set(cacheKey, raceWinner);
        return raceWinner;
      }
    }
    throw err;
  }
}

// ── Converts BigInt fields to Number so JSON.stringify doesn't throw ──────
// fileSizeBytes is the only BigInt in the schema. Number() is safe here
// because file sizes won't exceed Number.MAX_SAFE_INTEGER (8 petabytes).
function serializeMessage(messageOrArray) {
  const serialize = (msg) => {
    if (!msg) return msg;

    // Only map attachments if they exist, skip the iteration entirely otherwise
    const attachments = msg.attachments?.length
      ? msg.attachments.map((a) => ({
          ...a,
          fileSizeBytes:
            a.fileSizeBytes != null ? Number(a.fileSizeBytes) : null,
        }))
      : [];

    return {
      ...msg,
      conversationId: msg.conversation?.id ?? msg.conversationId,
      conversation: undefined,
      attachments,
    };
  };

  return Array.isArray(messageOrArray)
    ? messageOrArray.map(serialize)
    : serialize(messageOrArray);
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /messages — send a text message
// ─────────────────────────────────────────────────────────────────────────────
export const addMessage = async (req, res, next) => {
  try {
    const prisma = getPrismaInstance();
    const { message, from, to, languageCode } = req.body;

    if (!message || !from || !to) {
      return res
        .status(400)
        .json({ message: "from, to and message are required.", status: false });
    }

    const fromId = parseInt(from);
    const toId = parseInt(to);
    const originalLanguage = languageCode ?? "en";

    const conversation = await getOrCreateDirectConversation(
      prisma,
      fromId,
      toId,
    );

    // Run message creation and conversation update in parallel
    const [newMessage] = await Promise.all([
      prisma.newMessages.create({
        data: {
          conversationId: conversation.id,
          senderId: fromId,
          originalContent: message,
          originalLanguage,
          contentType: "text",
        },
        include: newMessageInclude,
      }),
      prisma.conversations.update({
        where: { id: conversation.id },
        data: { lastMessageAt: new Date() },
      }),
    ]);

    return res.status(201).json({ message: serializeMessage(newMessage) });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /messages/:from/:to — fetch conversation; mark messages as read
// ─────────────────────────────────────────────────────────────────────────────
export const getMessages = async (req, res, next) => {
  try {
    const prisma = getPrismaInstance();
    const fromId = parseInt(req.params.from);
    const toId = parseInt(req.params.to);

    const conversation = await getOrCreateDirectConversation(
      prisma,
      fromId,
      toId,
    );

    const messages = await prisma.newMessages.findMany({
      where: { conversationId: conversation.id, isDeleted: false },
      orderBy: { sentAt: "asc" },
      include: newMessageInclude,
    });

    // Collect IDs of messages NOT yet read by `fromId`
    const alreadyReadIds = new Set(
      messages.flatMap((m) =>
        m.reads.filter((r) => r.userId === fromId).map((r) => r.messageId),
      ),
    );
    const unreadIds = messages
      .filter((m) => m.senderId !== fromId && !alreadyReadIds.has(m.id))
      .map((m) => m.id);

    if (unreadIds.length) {
      // Upsert-style: createMany with skipDuplicates to avoid race conditions
      await prisma.messageReads.createMany({
        data: unreadIds.map((messageId) => ({ messageId, userId: fromId })),
        skipDuplicates: true,
      });

      // Reflect the new reads in the returned payload (optimistic update)
      const now = new Date();
      messages.forEach((msg) => {
        if (unreadIds.includes(msg.id)) {
          msg.reads.push({ messageId: msg.id, userId: fromId, readAt: now });
        }
      });
    }

    return res.status(200).json({
      conversationId: conversation.id,
      messages: serializeMessage(messages),
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /messages/add-image — upload an image message
// ─────────────────────────────────────────────────────────────────────────────
export const addImageMessage = async (req, res, next) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ message: "Image is required.", status: false });
    }

    const date = Date.now();
    const fileName = `uploads/images/${date}_${req.file.originalname}`;
    renameSync(req.file.path, fileName);

    const prisma = getPrismaInstance();
    const { from, to } = req.query;

    if (!from || !to) {
      return res
        .status(400)
        .json({ message: "'from' and 'to' are required.", status: false });
    }

    const fromId = parseInt(from);
    const toId = parseInt(to);

    const conversation = await getOrCreateDirectConversation(
      prisma,
      fromId,
      toId,
    );

    // Images have no translatable text; originalContent holds the file path,
    // originalLanguage defaults to sender's language (or "en")
    const sender = await prisma.users.findUnique({
      where: { id: fromId },
      select: { languageCode: true },
    });

    const newMessage = await prisma.newMessages.create({
      data: {
        conversationId: conversation.id,
        senderId: fromId,
        originalContent: fileName, // file path / URL
        originalLanguage: sender?.languageCode ?? "en",
        contentType: "image",
        attachments: {
          create: {
            fileUrl: fileName,
            fileType: req.file.mimetype ?? "image/jpeg",
            fileSizeBytes: BigInt(req.file.size ?? 0),
          },
        },
      },
      include: newMessageInclude,
    });

    await prisma.conversations.update({
      where: { id: conversation.id },
      data: { lastMessageAt: newMessage.sentAt },
    });

    return res.status(201).json({ message: serializeMessage(newMessage) });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /messages/add-audio — upload a voice/audio message
// ─────────────────────────────────────────────────────────────────────────────
export const addAudioMessage = async (req, res, next) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ message: "Audio is required.", status: false });
    }

    const date = Date.now();
    const fileName = `uploads/recordings/${date}_${req.file.originalname}`;
    renameSync(req.file.path, fileName);

    const prisma = getPrismaInstance();
    const { from, to } = req.query;

    if (!from || !to) {
      return res
        .status(400)
        .json({ message: "'from' and 'to' are required.", status: false });
    }

    const fromId = parseInt(from);
    const toId = parseInt(to);

    const conversation = await getOrCreateDirectConversation(
      prisma,
      fromId,
      toId,
    );

    const sender = await prisma.users.findUnique({
      where: { id: fromId },
      select: { languageCode: true },
    });

    const newMessage = await prisma.newMessages.create({
      data: {
        conversationId: conversation.id,
        senderId: fromId,
        originalContent: fileName,
        originalLanguage: sender?.languageCode ?? "en",
        contentType: "audio",
        attachments: {
          create: {
            fileUrl: fileName,
            fileType: req.file.mimetype ?? "audio/webm",
            fileSizeBytes: BigInt(req.file.size ?? 0),
          },
        },
      },
      include: newMessageInclude,
    });

    await prisma.conversations.update({
      where: { id: conversation.id },
      data: { lastMessageAt: newMessage.sentAt },
    });

    return res.status(201).json({ message: serializeMessage(newMessage) });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /messages/contacts/:from — inbox: all contacts + their latest message
// ─────────────────────────────────────────────────────────────────────────────
export const getInitialContactsWithMessages = async (req, res, next) => {
  try {
    const prisma = getPrismaInstance();
    const userId = parseInt(req.params.from);

    // ── Single query: user language + all memberships in parallel ────────────
    const [requestingUser, memberships] = await Promise.all([
      prisma.users.findUnique({
        where: { id: userId },
        select: { languageCode: true },
      }),
      prisma.conversationMembers.findMany({
        where: { userId },
        include: {
          conversation: {
            include: {
              members: {
                include: { user: userSelect },
              },
              messages: {
                where: { isDeleted: false },
                orderBy: { sentAt: "desc" },
                take: 1,
                include: newMessageInclude,
              },
            },
          },
        },
        orderBy: {
          conversation: { lastMessageAt: "desc" },
        },
      }),
    ]);

    const viewerLang = requestingUser?.languageCode ?? "en";

    // ── Collect all conversationIds up front ─────────────────────────────────
    const conversationIds = memberships
      .map((m) => m.conversation.id)
      .filter(Boolean);

    // ── Single batched unread count query for ALL conversations ──────────────
    // Groups by conversationId so we avoid N individual count() calls
    const unreadCounts = await prisma.newMessages.groupBy({
      by: ["conversationId"],
      where: {
        conversationId: { in: conversationIds },
        isDeleted: false,
        senderId: { not: userId },
        reads: { none: { userId } },
      },
      _count: { id: true },
    });

    // Build a lookup map: conversationId → unread count
    const unreadMap = new Map(
      unreadCounts.map((r) => [r.conversationId, r._count.id]),
    );

    // ── Build contacts ────────────────────────────────────────────────────────
    const contactsMap = new Map();

    for (const membership of memberships) {
      const { conversation } = membership;
      const otherMember = conversation.members.find((m) => m.userId !== userId);
      if (!otherMember) continue;

      const latestMessage = conversation.messages[0] ?? null;
      const unreadCount = unreadMap.get(conversation.id) ?? 0;

      // ── Resolve localized last message text ──────────────────────────────
      let localizedMessage = null;
      if (latestMessage) {
        const original = latestMessage.originalContent;
        const isSameLanguage =
          !viewerLang || latestMessage.originalLanguage === viewerLang;

        if (isSameLanguage) {
          localizedMessage = original;
        } else {
          const translation = latestMessage.translations?.find(
            (t) => t.targetLanguage === viewerLang,
          );
          localizedMessage = translation?.translatedContent ?? original;
        }
      }

      contactsMap.set(otherMember.userId, {
        ...otherMember.user,
        conversationId: conversation.id,
        totalUnreadMessages: unreadCount,
        ...(latestMessage && {
          messageId: latestMessage.id,
          type: latestMessage.contentType,
          message: localizedMessage,
          sentAt: latestMessage.sentAt,
          senderId: latestMessage.senderId,
          messageLanguage: latestMessage.language ?? null,
          translations: latestMessage.translations,
          reads: latestMessage.reads ?? [],
        }),
      });
    }

    return res.status(200).json({
      users: Array.from(contactsMap.values()),
      onlineUsers: Array.from(onlineUsers.keys()),
    });
  } catch (err) {
    next(err);
  }
};
