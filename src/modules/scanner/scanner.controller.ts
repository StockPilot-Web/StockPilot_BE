import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../config/db';
import { ForbiddenError } from '../../common/errors/app-error';
import { scannerService } from './scanner.service';

const EXPO_PROJECT_ID = process.env.EXPO_PROJECT_ID || 'd110abc6-8b30-4959-8df7-7528b7134272';
const EXPO_CHANNEL_NAME = process.env.EXPO_CHANNEL_NAME || 'production';
const EXPO_RUNTIME_VERSION = process.env.EXPO_RUNTIME_VERSION || '1.0.0';
const FALLBACK_EXPO_GROUP_ID = '4cd6e171-aa28-402b-af6f-0a48be3c4b47';
const EXPO_CACHE_TTL_MS = 60_000;

let cachedExpoUrl: { url: string; updateGroup: string; fetchedAt: number } | null = null;

export class ScannerController {
  /**
   * GET /api/v1/scanner/expo-url
   * Queries Expo's update manifest endpoint for the latest published updateGroup on the configured channel.
   */
  async getLatestExpoUrl(_req: Request, res: Response, _next: NextFunction) {
    const now = Date.now();
    if (cachedExpoUrl && now - cachedExpoUrl.fetchedAt < EXPO_CACHE_TTL_MS) {
      return res.status(200).json({
        success: true,
        data: {
          url: cachedExpoUrl.url,
          updateGroup: cachedExpoUrl.updateGroup,
          channel: EXPO_CHANNEL_NAME,
          cached: true,
        },
      });
    }

    try {
      const response = await fetch(`https://u.expo.dev/${EXPO_PROJECT_ID}`, {
        method: 'GET',
        headers: {
          'expo-platform': 'android',
          'expo-runtime-version': EXPO_RUNTIME_VERSION,
          'expo-channel-name': EXPO_CHANNEL_NAME,
          'expo-protocol-version': '1',
          accept: 'multipart/mixed, application/json',
        },
        signal: AbortSignal.timeout(5000),
      });

      if (response.ok) {
        const body = await response.text();
        const match = body.match(/"updateGroup"\s*:\s*"([a-f0-9-]+)"/i);
        if (match?.[1]) {
          const updateGroup = match[1];
          const url = `exp://u.expo.dev/${EXPO_PROJECT_ID}/group/${updateGroup}`;
          cachedExpoUrl = { url, updateGroup, fetchedAt: now };
          return res.status(200).json({
            success: true,
            data: {
              url,
              updateGroup,
              channel: EXPO_CHANNEL_NAME,
              cached: false,
            },
          });
        }
      }
    } catch {
      // Fall through to cached/fallback URL when Expo is unreachable
    }

    const fallbackGroup = cachedExpoUrl?.updateGroup || FALLBACK_EXPO_GROUP_ID;
    const fallbackUrl = `exp://u.expo.dev/${EXPO_PROJECT_ID}/group/${fallbackGroup}`;
    return res.status(200).json({
      success: true,
      data: {
        url: fallbackUrl,
        updateGroup: fallbackGroup,
        channel: EXPO_CHANNEL_NAME,
        fallback: true,
      },
    });
  }

  /**
   * POST /api/v1/scanner/pair
   * Authenticated pairing endpoint: binds the logged-in mobile user to their own 6-character Web POS session.
   * Never mints or switches user JWTs (prevents cross-role privilege escalation via visible POS codes).
   */
  async pairSession(req: Request, res: Response, next: NextFunction) {
    try {
      const caller = req.user;
      if (!caller?.storeId) {
        return res.status(403).json({ success: false, error: { message: 'User is not associated with a store' } });
      }

      const code = (req.body?.code || '').toUpperCase().trim();
      if (!code || code.length !== 6) {
        return res.status(400).json({ success: false, error: { message: 'Vui lòng nhập đúng 6 ký tự mã ghép nối.' } });
      }

      const session = scannerService.findActiveSession(code);
      if (!session) {
        return res.status(404).json({ success: false, error: { message: 'Mã ghép nối không hợp lệ hoặc đã hết hạn.' } });
      }

      if (session.storeId !== caller.storeId) {
        throw new ForbiddenError('Mã ghép nối không thuộc cửa hàng của bạn.');
      }

      if (session.userId !== caller.userId) {
        throw new ForbiddenError(
          'Mã ghép nối này thuộc về tài khoản khác trong cửa hàng. Vui lòng dùng đúng mã POS của tài khoản bạn đang đăng nhập.'
        );
      }

      const [store, user] = await Promise.all([
        prisma.store.findFirst({
          where: { id: caller.storeId, isActive: true },
          select: { id: true, name: true, code: true },
        }),
        prisma.user.findFirst({
          where: { id: caller.userId, storeId: caller.storeId, isActive: true },
          select: { id: true, email: true, fullName: true, role: true, storeId: true },
        }),
      ]);

      if (!store || !user) {
        throw new ForbiddenError('Tài khoản hoặc cửa hàng hiện không còn hoạt động.');
      }

      return res.status(200).json({
        success: true,
        data: {
          code: session.code,
          label: session.label,
          expiresAt: session.expiresAt,
          store,
          user,
        },
      });
    } catch (err) {
      return next(err);
    }
  }

  /**
   * POST /api/v1/scanner/sessions
   * Create a new pairing session. Returns the 6-char code.
   */
  async createSession(req: Request, res: Response, next: NextFunction) {
    try {
      const { userId, storeId } = req.user!;
      if (!storeId) {
        return res.status(403).json({ success: false, error: { message: 'User is not associated with a store' } });
      }
      const label = req.body?.label as string | undefined;
      const session = await scannerService.createSession(storeId, userId, label);

      return res.status(201).json({
        success: true,
        data: {
          code: session.code,
          label: session.label,
          expiresAt: session.expiresAt,
          scanCount: session.scanCount,
        },
      });
    } catch (err) {
      return next(err);
    }
  }

  /**
   * GET /api/v1/scanner/sessions
   * List active sessions for this store.
   */
  listSessions(req: Request, res: Response, next: NextFunction) {
    try {
      const { storeId, userId } = req.user!;
      if (!storeId) {
        return res.status(403).json({ success: false, error: { message: 'User is not associated with a store' } });
      }
      const sessions = scannerService.listSessions(storeId, userId);
      return res.json({
        success: true,
        data: sessions.map((s) => ({
          code: s.code,
          label: s.label,
          expiresAt: s.expiresAt,
          scanCount: s.scanCount,
          createdAt: s.createdAt,
        })),
      });
    } catch (err) {
      return next(err);
    }
  }

  /**
   * GET /api/v1/scanner/sessions/:code
   * Check if a specific session is valid.
   */
  getSession(req: Request, res: Response, next: NextFunction) {
    try {
      const { storeId, userId } = req.user!;
      if (!storeId) {
        return res.status(403).json({ success: false, error: { message: 'User is not associated with a store' } });
      }
      const { code } = req.params;
      const session = scannerService.getSession(code.toUpperCase(), storeId, userId);
      return res.json({
        success: true,
        data: {
          code: session.code,
          label: session.label,
          expiresAt: session.expiresAt,
          scanCount: session.scanCount,
          createdAt: session.createdAt,
        },
      });
    } catch (err) {
      return next(err);
    }
  }

  /**
   * GET /api/v1/scanner/sessions/:code/events
   * SSE endpoint — web browser subscribes here to receive scan events in real time.
   */
  subscribeToSession(req: Request, res: Response, next: NextFunction) {
    try {
      const { storeId, userId } = req.user!;
      if (!storeId) {
        return res.status(403).json({ success: false, error: { message: 'User is not associated with a store' } });
      }
      const { code } = req.params;

      // Validate ownership BEFORE flushing 200 SSE headers so unauthorized callers get 403/404 JSON
      scannerService.getSession(code.toUpperCase(), storeId, userId);

      // Set SSE headers
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
      res.flushHeaders();

      // Send initial connected event
      res.write(`event: connected\ndata: ${JSON.stringify({ code, message: 'Scanner session connected' })}\n\n`);

      // Register this SSE client
      scannerService.registerSseClient(code.toUpperCase(), storeId, res, userId);

      // Send heartbeat every 25s to keep connection alive
      const heartbeat = setInterval(() => {
        try {
          res.write(': heartbeat\n\n');
        } catch (_) {
          clearInterval(heartbeat);
        }
      }, 25000);

      // Clean up when client disconnects
      req.on('close', () => {
        clearInterval(heartbeat);
        scannerService.removeSseClient(code.toUpperCase(), res);
      });
    } catch (err) {
      return next(err);
    }
  }

  /**
   * POST /api/v1/scanner/sessions/:code/scan
   * Mobile app submits a scanned barcode. Backend looks up product and pushes to SSE clients.
   */
  async processScan(req: Request, res: Response, next: NextFunction) {
    try {
      const { storeId, userId } = req.user!;
      if (!storeId) {
        return res.status(403).json({ success: false, error: { message: 'User is not associated with a store' } });
      }
      const { code } = req.params;
      const { barcode } = req.body;

      const result = await scannerService.processScan(code.toUpperCase(), barcode, storeId, userId);

      return res.json({
        success: true,
        data: result,
      });
    } catch (err) {
      return next(err);
    }
  }

  /**
   * DELETE /api/v1/scanner/sessions/:code
   * Close/invalidate a scan session.
   */
  closeSession(req: Request, res: Response, next: NextFunction) {
    try {
      const { storeId, userId } = req.user!;
      if (!storeId) {
        return res.status(403).json({ success: false, error: { message: 'User is not associated with a store' } });
      }
      const { code } = req.params;
      scannerService.closeSession(code.toUpperCase(), storeId, userId);

      return res.json({ success: true, data: { message: 'Session closed' } });
    } catch (err) {
      return next(err);
    }
  }
}
