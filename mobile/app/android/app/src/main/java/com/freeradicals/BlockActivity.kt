package com.freeradicals

import android.os.Bundle
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

/**
 * The block screen, full screen, over whatever the user just opened.
 *
 * It renders the `FreeRadicalsBlock` surface registered in index.js — the same
 * BlockScreen component the app itself composes with, so there is one block
 * screen rather than two that drift apart.
 */
class BlockActivity : ReactActivity() {

    override fun getMainComponentName(): String = "FreeRadicalsBlock"

    override fun createReactActivityDelegate(): ReactActivityDelegate =
        object : DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled) {
            override fun getLaunchOptions(): Bundle =
                Bundle().apply {
                    putString("appId", intent.getStringExtra(EXTRA_APP_ID))
                    // "app" or "device": the same screen asks for a post either
                    // way, but what it says and what it will accept differ.
                    putString("mode", intent.getStringExtra(EXTRA_MODE) ?: MODE_APP)
                }
        }

    /**
     * Back must not simply dismiss the gate — that would make the block screen
     * a suggestion. The user's ways out are to post, or to leave.
     *
     * In device mode there is nowhere to leave to: moving the task back would
     * uncover the home screen, which is the whole thing being gated. So back
     * does nothing at all there, and the home button is answered by the
     * launcher role instead (see DeviceGate).
     */
    override fun onBackPressed() {
        if (intent.getStringExtra(EXTRA_MODE) == MODE_DEVICE) return
        moveTaskToBack(true)
    }

    companion object {
        const val EXTRA_APP_ID = "appId"
        const val EXTRA_MODE = "mode"
        const val MODE_APP = "app"
        const val MODE_DEVICE = "device"
    }
}
