import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import { Server } from "socket.io";
import AuthRoutes from "./routes/AuthRoutes.js";
import MessageRoutes from "./routes/MessageRoutes.js";
import { translateMessage } from "./utils/translateChat.js";
import getPrismaInstance from "./utils/PrismaClient.js";

dotenv.config();

const app = express();

app.use(
  cors({
    origin: process.env.CLIENT_ORIGIN || "http://localhost:3000",
  }),
);
app.use(express.json());

app.use("/uploads/images", express.static("uploads/images"));
app.use("/uploads/recordings", express.static("uploads/recordings"));

app.use("/api/auth", AuthRoutes);
app.use("/api/messages", MessageRoutes);

// Wrap server startup in an async function
const startServer = async () => {
  const prisma = getPrismaInstance();

  // Ensure DB is connected before starting
  await prisma.$connect();
  console.log("Database connected successfully");

  const server = app.listen(process.env.PORT || 5000, () => {
    console.log(`Server is running on port ${process.env.PORT || 5000}`);
  });

  const io = new Server(server, {
    cors: {
      origin: process.env.CLIENT_ORIGIN || "http://localhost:3000",
    },
  });

  global.onlineUsers = new Map();

  io.on("connection", (socket) => {
    global.chatSocket = socket;

    // ── presence ──────────────────────────────────────────────────────────────
    socket.on("add-user", (userId) => {
      onlineUsers.set(userId, socket.id);
      socket.broadcast.emit("online-users", {
        onlineUsers: Array.from(onlineUsers.keys()),
      });
    });

    socket.on("signout", (id) => {
      onlineUsers.delete(id);
      socket.broadcast.emit("online-users", {
        onlineUsers: Array.from(onlineUsers.keys()),
      });
    });

    // ── messaging ─────────────────────────────────────────────────────────────
    socket.on("send-msg", async (data) => {
      const recipientSocketId = onlineUsers.get(data.to);
      const senderSocketId = onlineUsers.get(data.from);

      const messageText =
        data.message?.originalContent || data.message?.message || "";
      const messageId = data.message?.id;
      const isTextMessage =
        data.message?.contentType === "text" && messageText.trim().length > 0;

      try {
        let translatedMessage = { ...data.message };

        if (isTextMessage) {
          const prisma = getPrismaInstance();

          // ── field names now match what MessageBar emits ──────────────────────
          const fromCode = data.senderLanguageCode; // 👈 fixed
          const toCode = data.receiverLanguageCode; // 👈 fixed

          // Guard: if languages are the same or either is missing, skip translation
          if (
            !fromCode ||
            !toCode ||
            fromCode === toCode ||
            senderSocketId === recipientSocketId
          ) {
            // Just deliver the original — no translation needed
            if (recipientSocketId) {
              socket.to(recipientSocketId).emit("msg-receive", {
                from: data.from,
                message: translatedMessage,
              });
              socket.to(recipientSocketId).emit("update-contact-lastmsg", {
                contactId: data.from,
                message: translatedMessage,
              });
            }
            if (senderSocketId) {
              socket.to(senderSocketId).emit("update-contact-lastmsg", {
                contactId: data.to,
                message: translatedMessage,
              });
            }
            return;
          }

          // ── Resolve full language names from DB ──────────────────────────────
          const [fromLang, toLang] = await Promise.all([
            prisma.languages.findUnique({
              where: { code: fromCode },
              select: { nameEnglish: true, code: true },
            }),
            prisma.languages.findUnique({
              where: { code: toCode },
              select: { nameEnglish: true, code: true },
            }),
          ]);

          const fromLanguageName =
            fromLang?.nameEnglish || fromLang?.nativeName || fromCode;
          const toLanguageName =
            toLang?.nameEnglish || toLang?.nativeName || toCode;
          const toLanguageCode = toLang?.code || toCode;

          // ── Translate ────────────────────────────────────────────────────────
          const translatedText = await translateMessage(
            messageText,
            fromLang,
            toLang,
          );

          // console.log(
          //   `[translate] "${messageText}" (${fromLanguageName}) → "${translatedText}" (${toLanguageName})`,
          // );

          translatedMessage = { ...data.message, translatedText };

          // ── Emit first (latency-critical) ────────────────────────────────────
          if (recipientSocketId) {
            socket.to(recipientSocketId).emit("msg-receive", {
              from: data.from,
              message: translatedMessage,
            });
            socket.to(recipientSocketId).emit("update-contact-lastmsg", {
              contactId: data.from,
              message: translatedMessage,
            });
          }
          if (senderSocketId) {
            socket.to(senderSocketId).emit("update-contact-lastmsg", {
              contactId: data.to,
              message: translatedMessage,
            });
          }

          // ── Persist translation ──────────────────────────────────────────────
          if (messageId && toLanguageCode) {
            await prisma.messageTranslations.upsert({
              where: {
                messageId_targetLanguage: {
                  messageId: String(messageId),
                  targetLanguage: toLanguageCode,
                },
              },
              update: {
                translatedContent: translatedText,
                translationSource: "machine",
                translatedAt: new Date(),
                isVerified: false,
              },
              create: {
                messageId: String(messageId),
                targetLanguage: toLanguageCode,
                translatedContent: translatedText,
                translationSource: "machine",
                isVerified: false,
              },
            });
            // console.log(
            //   `[db] Translation stored — messageId=${messageId} lang=${toLanguageCode}`,
            // );
          } else {
            console.warn(
              "[db] Skipped translation storage — missing messageId or toLanguageCode",
            );
          }

          return; // emit already handled above
        }

        // ── Non-text messages (image / audio) — emit only, no translation ────────
        if (recipientSocketId) {
          socket.to(recipientSocketId).emit("msg-receive", {
            from: data.from,
            message: translatedMessage,
          });
          socket.to(recipientSocketId).emit("update-contact-lastmsg", {
            contactId: data.from,
            message: translatedMessage,
          });
        }
        if (senderSocketId) {
          socket.to(senderSocketId).emit("update-contact-lastmsg", {
            contactId: data.to,
            message: translatedMessage,
          });
        }
      } catch (err) {
        console.error("[send-msg] Error:", err);

        socket.emit("translation-error", {
          messageId,
          error: "Translation failed — message delivered in original language.",
        });

        // Fallback: deliver original to recipient
        if (recipientSocketId) {
          socket.to(recipientSocketId).emit("msg-receive", {
            from: data.from,
            message: data.message,
          });
          socket.to(recipientSocketId).emit("update-contact-lastmsg", {
            contactId: data.from,
            message: data.message,
          });
        }
      }
    });
    // ── voice / video calls ───────────────────────────────────────────────────
    socket.on("outgoing-voice-call", (data) => {
      const recipientSocketId = onlineUsers.get(data.to);
      if (recipientSocketId) {
        socket.to(recipientSocketId).emit("incoming-voice-call", {
          from: data.from,
          roomId: data.roomId,
          callType: data.callType,
        });
      }
    });

    socket.on("outgoing-video-call", (data) => {
      const recipientSocketId = onlineUsers.get(data.to);
      if (recipientSocketId) {
        socket.to(recipientSocketId).emit("incoming-video-call", {
          from: data.from,
          roomId: data.roomId,
          callType: data.callType,
        });
      }
    });

    socket.on("reject-voice-call", (data) => {
      const callerSocketId = onlineUsers.get(data.from);
      if (callerSocketId) {
        socket.to(callerSocketId).emit("voice-call-rejected");
      }
    });

    socket.on("reject-video-call", (data) => {
      const callerSocketId = onlineUsers.get(data.from);
      if (callerSocketId) {
        socket.to(callerSocketId).emit("video-call-rejected");
      }
    });

    socket.on("accept-incoming-call", ({ id }) => {
      const callerSocketId = onlineUsers.get(id);
      if (callerSocketId) {
        socket.to(callerSocketId).emit("accept-call");
      } else {
        console.warn(
          `[accept-incoming-call] Caller ${id} is no longer online.`,
        );
      }
    });
  });

  // Graceful shutdown
  process.on("SIGINT", async () => {
    await prisma.$disconnect();
    console.log("Database disconnected. Server shutting down.");
    process.exit(0);
  });
};

// Catch and log any startup errors
startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
