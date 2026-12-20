package com.dubox.player

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.view.MotionEvent
import android.view.View
import kotlin.math.hypot

class PatternView(
    context: Context,
    private val onPatternCompleted: (String) -> Unit
) : View(context) {

    private val activeNodes = mutableListOf<Int>()
    private var fingerX = -1f
    private var fingerY = -1f
    private var isError = false

    private val nodeRingPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 5f
        color = Color.parseColor("#33FFFFFF")
    }
    private val activeRingPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 6f
        color = Color.parseColor("#00E676")
    }
    private val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
        color = Color.parseColor("#64748B")
    }
    private val activeDotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
        color = Color.parseColor("#00E676")
    }
    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 10f
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        color = Color.parseColor("#00E676")
    }

    fun flashError() {
        isError = true
        invalidate()
        postDelayed({
            isError = false
            activeNodes.clear()
            invalidate()
        }, 420)
    }

    private fun centerForIndex(idx: Int): Pair<Float, Float> {
        val size = minOf(width, height).toFloat()
        val cell = size / 3f
        val offsetX = (width - size) / 2f
        val offsetY = (height - size) / 2f
        val col = idx % 3
        val row = idx / 3
        return Pair(offsetX + cell * (col + 0.5f), offsetY + cell * (row + 0.5f))
    }

    private fun hitNode(x: Float, y: Float): Int? {
        val radius = minOf(width, height) / 9.5f
        for (i in 0 until 9) {
            val (cx, cy) = centerForIndex(i)
            if (hypot((x - cx).toDouble(), (y - cy).toDouble()) <= radius) {
                return i
            }
        }
        return null
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val strokeColor = if (isError) Color.parseColor("#EF4444") else Color.parseColor("#00E676")
        activeRingPaint.color = strokeColor
        activeDotPaint.color = strokeColor
        linePaint.color = strokeColor

        if (activeNodes.isNotEmpty()) {
            val path = Path()
            activeNodes.forEachIndexed { i, node ->
                val (cx, cy) = centerForIndex(node)
                if (i == 0) path.moveTo(cx, cy) else path.lineTo(cx, cy)
            }
            if (fingerX >= 0f && fingerY >= 0f && !isError) {
                path.lineTo(fingerX, fingerY)
            }
            canvas.drawPath(path, linePaint)
        }

        val outerR = minOf(width, height) / 11f
        val innerR = outerR * 0.34f
        for (i in 0 until 9) {
            val (cx, cy) = centerForIndex(i)
            val active = activeNodes.contains(i)
            canvas.drawCircle(cx, cy, outerR, if (active) activeRingPaint else nodeRingPaint)
            canvas.drawCircle(cx, cy, innerR, if (active) activeDotPaint else dotPaint)
        }
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                isError = false
                activeNodes.clear()
                fingerX = event.x
                fingerY = event.y
                hitNode(event.x, event.y)?.let { activeNodes.add(it) }
                invalidate()
                return true
            }
            MotionEvent.ACTION_MOVE -> {
                fingerX = event.x
                fingerY = event.y
                hitNode(event.x, event.y)?.let {
                    if (!activeNodes.contains(it)) activeNodes.add(it)
                }
                invalidate()
                return true
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                fingerX = -1f
                fingerY = -1f
                if (activeNodes.isNotEmpty()) {
                    val code = activeNodes.joinToString("-")
                    onPatternCompleted(code)
                }
                invalidate()
                return true
            }
        }
        return super.onTouchEvent(event)
    }
}
