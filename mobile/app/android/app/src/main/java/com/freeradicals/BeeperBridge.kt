package com.freeradicals

import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.net.Uri
import android.util.Log

/**
 * Sending through the user's Beeper account, from the device.
 *
 * Beeper has no cloud API a phone can call. Its official REST API runs on
 * localhost:23373 next to Beeper Desktop and stays bound to 127.0.0.1 unless
 * the user opens a tunnel — useless from a Pixel, and a bad idea besides, since
 * Beeper's own docs warn that exposing it "might allow others to send messages
 * on your behalf".
 *
 * What does work on-device is Beeper Android's ContentProvider. It is the only
 * documented programmatic send path, it needs no network of ours, and the
 * message goes out as the user, through whichever network that chat bridges.
 *
 * Beeper labels this API **Experimental** and says it is subject to change, so
 * every call here treats absence and failure as normal weather rather than as
 * something that cannot happen. If Beeper changes the contract, the gate must
 * fail toward "we could not confirm" and never toward "you posted".
 *
 * Documented surface (developers.beeper.com/android/content-providers):
 *   insert content://com.beeper.api/messages?roomId=&text=   -> URI or null
 *   query  content://com.beeper.api/chats                    -> roomId, title, ...
 *   query  content://com.beeper.api/messages                 -> isSentByMe, ...
 * Permissions: com.beeper.android.permission.{READ,SEND}_PERMISSION, both
 * runtime-requested, both deniable.
 */
object BeeperBridge {

    const val PACKAGE = "com.beeper.android"
    const val READ_PERMISSION = "com.beeper.android.permission.READ_PERMISSION"
    const val SEND_PERMISSION = "com.beeper.android.permission.SEND_PERMISSION"

    private const val AUTHORITY = "com.beeper.api"
    private const val TAG = "FreeRadicals"

    /** One chat the user could post into. */
    data class Chat(
        val roomId: String,
        val title: String,
        val protocol: String,
        val oneToOne: Boolean,
    )

    /**
     * What happened when we tried to send.
     *
     * `Sent` is only returned when Beeper handed back an id. Everything else is
     * a named failure, because "it probably went" is the one answer a gate must
     * never give: the whole point is that the window is bought with a real post.
     */
    sealed class Result {
        data class Sent(val messageId: String?) : Result()
        object NotInstalled : Result()
        object NoPermission : Result()
        data class Refused(val why: String) : Result()
    }

    fun isInstalled(context: Context): Boolean = try {
        context.packageManager.getPackageInfo(PACKAGE, 0)
        true
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    fun hasPermission(context: Context, permission: String): Boolean =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /**
     * The chats the user can choose from.
     *
     * An empty list is not the same as an error: Beeper returns no rows when it
     * is installed but not logged in, which is a state worth telling the user
     * about rather than rendering as "you have no chats".
     */
    fun chats(context: Context, limit: Int = 100): List<Chat> {
        if (!isInstalled(context) || !hasPermission(context, READ_PERMISSION)) return emptyList()

        val uri = Uri.parse("content://$AUTHORITY/chats").buildUpon()
            .appendQueryParameter("limit", limit.toString())
            .build()

        return try {
            context.contentResolver.query(uri, null, null, null, null).use { cursor ->
                if (cursor == null) return emptyList()
                buildList {
                    while (cursor.moveToNext()) {
                        val roomId = cursor.str("roomId") ?: continue
                        add(
                            Chat(
                                roomId = roomId,
                                title = cursor.str("title") ?: roomId,
                                protocol = cursor.str("protocol") ?: "unknown",
                                oneToOne = cursor.bool("oneToOne"),
                            ),
                        )
                    }
                }
            }
        } catch (e: Exception) {
            // An experimental provider in another app: a renamed column or a
            // withdrawn authority must not take the gate down with it.
            Log.w(TAG, "could not read Beeper chats", e)
            emptyList()
        }
    }

    /**
     * Send `text` to `roomId`, and report honestly whether it went.
     *
     * Beeper documents insert as returning a URI carrying roomId and messageId,
     * or null on failure. Null is the only documented failure signal: there is
     * no error body and no reason code, so "Refused" carries what little we can
     * infer rather than pretending to a diagnosis.
     *
     * What the docs do NOT say is whether a returned id means delivered,
     * accepted, or merely queued. So this returns Sent for "Beeper took it",
     * and the caller must not describe that to the user as "delivered".
     */
    fun send(context: Context, roomId: String, text: String): Result {
        if (!isInstalled(context)) return Result.NotInstalled
        if (!hasPermission(context, SEND_PERMISSION)) return Result.NoPermission
        if (text.isBlank()) return Result.Refused("there was nothing written to send")

        val uri = Uri.parse(
            "content://$AUTHORITY/messages?roomId=${Uri.encode(roomId)}&text=${Uri.encode(text)}",
        )

        return try {
            val result = context.contentResolver.insert(uri, null)
            if (result == null) {
                Log.w(TAG, "Beeper refused the message: insert returned null")
                Result.Refused("Beeper did not accept the message")
            } else {
                val id = result.getQueryParameter("messageId")
                Log.i(TAG, "Beeper accepted the message, id=${id ?: "none returned"}")
                Result.Sent(id)
            }
        } catch (e: SecurityException) {
            // The runtime permission can be revoked between the check and here.
            Log.w(TAG, "Beeper refused on permission", e)
            Result.NoPermission
        } catch (e: Exception) {
            Log.w(TAG, "Beeper send failed", e)
            Result.Refused(e.javaClass.simpleName)
        }
    }

    /**
     * Best-effort confirmation that something of ours is actually in the room.
     *
     * Deliberately NOT an id match. Beeper's docs do not say that the messageId
     * from insert is the same value as originalId in the messages table, and
     * assuming they match would make this report failure whenever that guess is
     * wrong — which is the worst possible direction for a check whose answer
     * decides whether someone's phone unlocks.
     *
     * So it asks a weaker question it can actually answer: is the newest message
     * in this room mine, and does its text match what I sent? Returns null for
     * "could not tell", which the caller must not treat as false.
     */
    fun confirm(context: Context, roomId: String, text: String): Boolean? {
        if (!hasPermission(context, READ_PERMISSION)) return null

        val uri = Uri.parse("content://$AUTHORITY/messages").buildUpon()
            .appendQueryParameter("roomIds", roomId)
            .appendQueryParameter("limit", "5")
            .build()

        return try {
            context.contentResolver.query(uri, null, null, null, null).use { cursor ->
                if (cursor == null || !cursor.moveToFirst()) return null
                do {
                    if (cursor.bool("isSentByMe") && cursor.str("text_content") == text) return true
                } while (cursor.moveToNext())
                false
            }
        } catch (e: Exception) {
            Log.w(TAG, "could not confirm the Beeper message", e)
            null
        }
    }

    private fun Cursor.str(column: String): String? {
        val i = getColumnIndex(column)
        return if (i < 0 || isNull(i)) null else getString(i)
    }

    private fun Cursor.bool(column: String): Boolean {
        val i = getColumnIndex(column)
        return i >= 0 && !isNull(i) && getInt(i) != 0
    }
}
