package com.github.tvbox.osc.ui.adapter;

import com.chad.library.adapter.base.BaseQuickAdapter;
import com.chad.library.adapter.base.BaseViewHolder;
import com.github.tvbox.osc.R;
import com.github.tvbox.osc.bean.MovieSort;

import java.util.ArrayList;

/**
 * @author pj567
 * @date :2020/12/21
 * @description:
 */
public class SortAdapter extends BaseQuickAdapter<MovieSort.SortData, BaseViewHolder> {
    private int mobileSelected;

    public void setMobileSelected(int position) {
        if (position == mobileSelected) return;
        int previous = mobileSelected;
        mobileSelected = position;
        if (previous < getData().size()) notifyItemChanged(previous);
        if (position < getData().size()) notifyItemChanged(position);
    }

    public SortAdapter() {
        super(R.layout.item_home_sort, new ArrayList<>());
    }

    @Override
    protected void convert(BaseViewHolder helper, MovieSort.SortData item) {
        helper.setText(R.id.tvTitle, item.name);
        if (com.github.tvbox.osc.BuildConfig.FLAVOR.equals("mobile")) {
            boolean selected = helper.getLayoutPosition() == mobileSelected;
            helper.itemView.setActivated(selected);
            helper.getView(R.id.tvTitle).setActivated(selected);
            helper.setVisible(R.id.tvFilter, selected && !item.filters.isEmpty() && item.filterSelectCount() == 0);
            helper.setVisible(R.id.tvFilterColor, selected && item.filterSelectCount() > 0);
        }
    }
}