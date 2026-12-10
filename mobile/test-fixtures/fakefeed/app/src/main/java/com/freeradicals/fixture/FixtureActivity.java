package com.freeradicals.fixture;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.TextView;

/**
 * Everything this app does. It exists to come to the foreground under a package
 * name the gate watches, so a test can check that the block screen covers it.
 */
public class FixtureActivity extends Activity {
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        TextView label = new TextView(this);
        label.setText("Fixture feed\n\nNot a real social network. Installed by the\nAndroid smoke test under a watched package name.");
        label.setGravity(Gravity.CENTER);
        label.setTextSize(18);
        label.setTextColor(Color.BLACK);
        label.setBackgroundColor(Color.WHITE);
        setContentView(label);
    }
}
